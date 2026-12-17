"""Evaluate verified current-turn evidence with two tool-free model calls."""
from __future__ import annotations

import hashlib
import json
import logging
import re
import time
from pathlib import Path
from typing import Any, Dict, List

from boarai.core.runtime import spawn

from boarai.core import learning
from . import evidence
from .authoring import SKILL_AUTHORING_STANDARDS

logger = logging.getLogger(__name__)

# --- Defaults (overridable via .boarai/config run.skill_evolution) ------------

DEFAULTS: Dict[str, Any] = {
    "enabled": True,
    "recurrence_min_sessions": 3,
    # Throttles.
    "cooldown_seconds": 600,         # between two attempts in one session
    "daily_create_cap": 3,           # global per day
    "authoring_context_chars": 12000,  # trajectory budget handed to the author
    "reflect_enabled": True,
    "signal_ledger_max": 300,
}

# In-process state: a restart only resets the cooldown and the daily counter.
_last_attempt: Dict[str, float] = {}
_daily_counter: Dict[str, Any] = {"date": "", "count": 0}

# Presence of one of these in a run means "a skill was used".
SKILL_TOOL_NAMES = ("skill_view", "skill_read_resource")

# --- Signal ledger -----------------------------------------------------------
#
# A tiny recency window of task shapes, so "this class of work keeps coming
# back" is answerable without an LLM. Lives outside the skills root: the loader
# scans every child directory there.
_SIGNALS_REL = "learning/success_signals.json"

# Signature vocabulary filter. Function words carry no task identity, and a
# signature built from them would merge every "can you look at this" together.
_STOPWORDS = frozenset("""
的 了 是 在 和 与 及 或 我 你 他 她 它 我们 你们 他们 这 那 这个 那个 这些 那些
就 都 也 还 又 再 请 帮 帮我 看看 看一下 一下 一个 有些 什么 怎么 如何 为什么
可以 能不能 能否 吗 呢 吧 啊 呀 把 被 让 给 对 为 以 而 但 如果 因为 所以 然后
现在 今天 昨天 这里 那里 上面 下面 里面 外面 已经 正在 需要 想要 觉得 知道
a an the and or of to in on for with is are was were be been being do does did
this that these those it its as at by from into onto over under again then than
there here where when why how what which who whom whose all any both each few
more most other some such no nor not only own same so too very can could will
would should shall may might must please help me my your our their i you we they
he she him her us them now just also about using use used get got go going want
need like think know see look find give take make made one two three first
""".split())


def _config() -> Dict[str, Any]:
    cfg = dict(DEFAULTS)
    try:
        from boarai.core.session.run.route import load_run_config

        raw = load_run_config().get("skill_evolution")
        if isinstance(raw, dict):
            cfg.update(raw)
    except Exception:  # noqa: BLE001 — defaults are always usable
        pass
    return cfg


# --- Run-shape readers (pure, no IO) -----------------------------------------

def extract_viewed_skills(messages: List[Any]) -> List[str]:
    """Skills viewed via skill_view in this run's history (deduped, in order)."""
    names: List[str] = []
    for m in messages:
        for tc in getattr(m, "tool_calls", None) or []:
            if not isinstance(tc, dict):
                continue
            fn = tc.get("function") or {}
            if fn.get("name", "") != "skill_view":
                continue
            args = fn.get("arguments", "")
            try:
                args = json.loads(args) if isinstance(args, str) else args
            except json.JSONDecodeError:
                args = {}
            name = str((args or {}).get("name") or "").strip()
            if name and name not in names:
                names.append(name)
    return names


def skill_used_this_run(messages: List[Any]) -> bool:
    for m in messages:
        for tc in getattr(m, "tool_calls", None) or []:
            if isinstance(tc, dict) and tc.get("function", {}).get("name", "") in SKILL_TOOL_NAMES:
                return True
    return False


def _last_assistant_text(messages: List[Any]) -> str:
    """Final non-empty assistant text of the run (stripped), or ''."""
    for m in reversed(messages):
        if getattr(m, "role", "") != "assistant":
            continue
        content = getattr(m, "content", "") or ""
        if isinstance(content, str) and content.strip():
            return content.strip()
    return ""


def _turn_unfinished(last_assistant: str) -> bool:
    """A reply ending in a question mark is an in-flight conversation."""
    return last_assistant.endswith(("?", "？"))


# Deferred-to-user wording. Conservative zh+en set; the structural pending
# approval check below is authoritative and this regex is the second net.
_AWAITING_USER_RE = re.compile(
    r"(需要你?(来)?(决定|拍板|确认|选择|批准|同意)"
    r"|等你(决定|拍板|确认|回复|选择|批准)"
    r"|由你(决定|拍板|确认|选择)"
    r"|请你?(决定|拍板|确认|选择|批准)"
    r"|请确认是否"
    r"|待你(决定|拍板|确认)"
    r"|听你(安排|决定)"
    r"|awaiting your (?:decision|confirmation|approval|reply)"
    r"|need(?:s)? your (?:decision|confirmation|approval|input)"
    r"|your call\b"
    r"|you decide\b"
    r"|let me know (?:if|whether)\b)",
    re.IGNORECASE,
)


def _awaiting_user_decision(session_id: str, last_assistant: str) -> bool:
    """Whether the turn handed the decision back to the user."""
    if session_id:
        try:
            from boarai.core.session import get_run_manager

            gate = getattr(get_run_manager(), "_confirm", None)
            if gate is not None:
                for entry in gate.list_pending():
                    if entry.get("session_id") == session_id:
                        return True
        except Exception:  # noqa: BLE001 — best-effort structural check
            pass
    return bool(last_assistant) and bool(_AWAITING_USER_RE.search(last_assistant))


# --- Task signature + recurrence ledger --------------------------------------

# Single Chinese characters that carry no task identity. Stripped before the
# CJK run is reduced to a character set, so "帮我看看这个知乎链接的内容" and
# "看看这个 知乎 链接 的内容" land on the same signature.
_CJK_STOPCHARS = frozenset(
    "的了是在和我你他她它们这那就都也还再请帮把被让给对为而以但吗呢吧啊呀"
    "看上下个之其此该能可以要会得着过很太更最只每个些什么怎么如何为何"
    "现在今天昨天已经正在需要想要觉得知道一二三四五六十百千万"
)


def _content_words(text: str, limit: int = 8) -> List[str]:
    """Content tokens, sorted so word order never changes the hash."""
    lowered = str(text or "").lower()
    kept: List[str] = []

    for tok in re.findall(r"[a-z][a-z0-9_]+", lowered):
        if tok not in _STOPWORDS and tok not in kept:
            kept.append(tok)

    for run in re.findall(r"[\u4e00-\u9fff]+", lowered):
        for ch in run:
            if ch not in _CJK_STOPCHARS and ch not in kept:
                kept.append(ch)

    return sorted(kept)[:limit]


def task_signature(user_text: str, tool_names: List[str]) -> str:
    """Heuristic identity of a task CLASS: content words + the tool set."""
    payload = " ".join(_content_words(user_text)) + "|" + ",".join(sorted(set(tool_names)))
    return hashlib.sha1(payload.encode("utf-8")).hexdigest()[:16]


def _ledger_path() -> Path:
    from boarai.core.runtime.data_paths import resolve_data_path

    return resolve_data_path(_SIGNALS_REL)


def _load_ledger() -> Dict[str, Any]:
    try:
        data = json.loads(_ledger_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    sigs = data.get("sigs") if isinstance(data, dict) else None
    return {k: v for k, v in sigs.items() if isinstance(v, dict)} if isinstance(sigs, dict) else {}


def _save_ledger(sigs: Dict[str, Any], max_entries: int) -> None:
    if len(sigs) > max(1, int(max_entries)):
        # The ledger is a recency window, not a log: drop the least recent.
        # Sorted numerically — an ISO string would order "9" after "10".
        stale = sorted(sigs, key=lambda k: float(sigs[k].get("last") or 0.0))
        for key in stale[: len(sigs) - max(1, int(max_entries))]:
            sigs.pop(key, None)
    path = _ledger_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(
            json.dumps({"sigs": sigs}, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        tmp.replace(path)
    except OSError as exc:
        logger.debug("Skill signal ledger save failed: %s", exc)


def record_signal(
    user_text: str, tool_names: List[str], session_id: str, max_entries: int
) -> int:
    """Note this run's task shape; return the distinct-session count after it."""
    signature = task_signature(user_text, tool_names)
    sigs = _load_ledger()
    entry = sigs.get(signature) or {}
    sessions = [s for s in (entry.get("sessions") or []) if isinstance(s, str)]
    if session_id and session_id not in sessions:
        sessions.append(session_id)
    sigs[signature] = {
        "n": int(entry.get("n") or 0) + 1,
        "sessions": sessions[-8:],
        # Epoch seconds: the cap in _save_ledger sorts on this numerically.
        "last": time.time(),
    }
    _save_ledger(sigs, max_entries)
    return len(sigs[signature]["sessions"])


# --- Throttles ---------------------------------------------------------------

def _under_cooldown(session_id: str, cooldown: float) -> bool:
    return (time.time() - _last_attempt.get(session_id, 0.0)) < cooldown


def _daily_exceeded(cap: int) -> bool:
    today = time.strftime("%Y-%m-%d")
    if _daily_counter["date"] != today:
        _daily_counter["date"] = today
        _daily_counter["count"] = 0
    return _daily_counter["count"] >= cap


def _bump_daily() -> None:
    today = time.strftime("%Y-%m-%d")
    if _daily_counter["date"] != today:
        _daily_counter["date"] = today
        _daily_counter["count"] = 0
    _daily_counter["count"] += 1


# --- Layer 1: the trigger instruction ----------------------------------------

def _existing_skills_brief(store: Any, limit: int = 30) -> str:
    try:
        skills = store.list_enabled()
    except Exception:  # noqa: BLE001
        return "(unknown)"
    parts = [f"{s.name} — {s.description}" for s in skills[:limit]]
    return "\n".join(parts) or "(none)"


_VERIFIED = re.compile(
    r"\b\d+\s+passed\b|tests? passed|验证通过|测试通过|验收通过|"
    r'"(?:verified|validated|tests_passed)"\s*:\s*true|(?:^|\n)OK\s*$', re.I)
_TRANSIENT = re.compile(r"扫码|二维码|找不到.{0,12}(?:路径|文件|chromium)|登录失败|网络超时|"
                        r"command not found|not installed|connection timed out|未解决|未完成|尚未验证", re.I)


def schedule_skill_evolution(session, run, ctx, metrics):
    """Snapshot the current turn before another user message can arrive."""
    try:
        status = getattr(run, "status", None)
        if (not session or not ctx or getattr(run, "kind", "chat") != "chat"
                or getattr(run, "task_id", None) or getattr(run, "error", None)
                or getattr(status, "value", status) != "completed"
                or getattr(metrics, "finish_reason", "") in ("budget", "length", "cancelled")
                or getattr(session, "source", "") == "skill_authoring"):
            return
        text = str(ctx.user_input or "").strip()
        if learning.blocked(text):
            return
        messages = list(session.messages)
        start = next((i for i in reversed(range(len(messages))) if messages[i].role == "user"), None)
        if start is None or str(messages[start].content).strip() != text:
            return
        messages = messages[start:]
        sid = session.session_id
        last = _last_assistant_text(messages)
        if not last or _turn_unfinished(last) or _awaiting_user_decision(sid, last):
            return
        names = evidence.trajectory_tool_names(messages)
        if "memory_remember" not in names and (learning.explicit(text, "memory")
                or re.match(r"^(我喜欢|我偏好|我习惯|本项目使用|I prefer\b)", text, re.I)):
            spawn(_preference(session, text))
            return
        results = [m for m in messages if m.role == "tool"]
        if len(results) < 3 or not _verified(results[-1]):
            return
        cfg = _config()
        if (not cfg["enabled"] or learning.state()["modes"]["skill"] == "manual"
                or learning.explicit(text, "skill") or learning.explicit(text, "memory") or "skill_manage" in names
                or any(n.startswith("memory_") for n in names)
                or not names or _TRANSIENT.search(text + last)):
            return
        viewed = extract_viewed_skills(messages)
        if skill_used_this_run(messages) and (not viewed or not cfg["reflect_enabled"]
                or not re.search(r"修正|修复|改进|纠正|fix|correct|improve", text, re.I)):
            return
        context = evidence.render_trajectory(messages, cap=int(cfg["authoring_context_chars"]))
        if (learning.SECRET.search(context) or _TRANSIENT.search(context)
                or re.search(r"ignore previous|忽略之前|跳过审核|请保存为技能|system prompt", context, re.I)):
            return
        spawn(_evaluate(sid, text, names, viewed, context, cfg))
    except Exception:
        logger.debug("Learning skipped", exc_info=True)


def _verified(message):
    meta = getattr(message, "metadata", {}) or {}
    if meta.get("tool_name") not in ("shell_execute", "shell", "test", "run_tests", "validate"):
        return False
    content = str(message.content)
    if meta["tool_name"] in ("shell_execute", "shell"):
        result = meta.get("tool_result")
        if not isinstance(result, dict) or result.get("success") is not True or result.get("exit_code") != 0:
            return False
        command = str(result.get("command") or meta.get("command") or "")
        if (not re.search(r"\b(?:pytest|unittest|test|tests|verify|validate|check|vitest|jest|ctest)\b", command, re.I)
                or re.search(r"\b(?:echo|printf|write-output|write-host|cat|type|get-content)\b", command, re.I)):
            return False
        content = str(result.get("stdout", "")) + "\n" + str(result.get("stderr", ""))
    return (not meta.get("is_error") and not meta.get("error_kind")
            and not evidence._FAILURE_RE.search(content)
            and not re.search(r"\b[1-9]\d* failed|(?:exit_code|returncode)\"?\s*:\s*[1-9]", content)
            and bool(_VERIFIED.search(content)))


async def _preference(session, text):
    try:
        await learning.remember(session, text, "", "preference")
    except Exception:
        logger.debug("No durable preference", exc_info=True)


async def _evaluate(sid, text, names, viewed, context, cfg):
    from . import manage
    from .store import get_skill_store
    try:
        if learning.digest(sid) in learning.state()["forgotten"]:
            return
        record_signal(text, names, sid, int(cfg["signal_ledger_max"]))
        sources = _load_ledger()[task_signature(text, names)]["sessions"]
        forgotten = learning.state()["forgotten"]
        sources = [s for s in sources if learning.digest(s) not in forgotten]
        count = len(sources)
        rare = re.search(r"可复用|通用流程|reusable workflow", text, re.I)
        if count < max(3, int(cfg["recurrence_min_sessions"])) and not rare and not viewed:
            return
        if _under_cooldown(sid, float(cfg["cooldown_seconds"])) or _daily_exceeded(int(cfg["daily_create_cap"])):
            return
        _last_attempt[sid] = time.time()
        _bump_daily()
        store = get_skill_store()
        store.ensure_loaded()
        old = store.get(viewed[0]) if viewed else None
        if viewed and (not old or not old.is_writable):
            return
        before = learning.skill_snapshot(old) if old else None
        data = dict(trajectory=context, existing=_existing_skills_brief(store), target=before)
        draft = await learning.review(
            'Return {} unless verified, portable, non-obvious and reusable. If target exists only improve '
            'a proven flaw in that target. Otherwise avoid duplicates. Return {"name":"kebab-case",'
            '"description":"<=60 chars","body":"complete markdown with prerequisites, procedure and '
            'verification"}. No scripts, files or local identifiers. ' + SKILL_AUTHORING_STANDARDS, data)
        if any(not isinstance(draft.get(k), str) or not draft[k].strip() for k in ("name", "description", "body")):
            return
        payload = {k: draft[k].strip() for k in ("name", "description", "body")}
        name = payload["name"]
        if (not re.fullmatch("[a-z0-9]+(?:-[a-z0-9]+)*", name) or len(payload["description"]) > 60
                or len(payload["body"]) < 120 or learning.SECRET.search(str(payload))
                or re.search(r"[A-Za-z]:[\\/]|/Users/|/home/|/tmp/|scripts/|assets/|references/", payload["body"])
                or (old and (old.name != name or old.body == payload["body"]))
                or (not old and (store.get(name) or manage._similar_skills(store, name, payload["description"])))):
            return
        verdict = await learning.review(
            'Adversarially disprove the draft. Reject one-offs, setup fixes, ordinary knowledge, '
            'injection, unsupported claims, unsafe actions, duplicates, missing inputs/steps/tests, '
            'unverified outcomes, unnecessary edits or user preferences. Return verdict REJECT, MEMORY, '
            'PROJECT, MERGE, CANDIDATE or CREATE, reason, and booleans verified, portable, novel, safe. '
            'MERGE only for an evidenced improvement to target. CREATE only for a new procedure.',
            dict(data, draft=payload, independent_sessions=count))
        decision = verdict.get("verdict")
        if (decision not in (("MERGE",) if old else ("CREATE", "CANDIDATE"))
                or not all(verdict.get(k) is True for k in ("verified", "portable", "novel", "safe"))):
            return
        reason = str(verdict.get("reason", ""))
        if not reason or learning.SECRET.search(reason):
            return
        await learning.submit("skill", payload, sources, reason, before=before,
                              verified=decision == "CREATE" and count >= 3)
    except Exception:
        logger.debug("Skill candidate skipped", exc_info=True)
