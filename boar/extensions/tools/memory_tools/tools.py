"""
Memory tools — active long-term memory operations for the LLM.

Since v1.5 one-way isolation, extensions may import core.* directly.
These tools talk to the MemoryManager (core.memory) so the agent can
actively recall, store, list and forget memory entries instead of only
relying on passive auto-injection (memory-horizon).

Design notes (see docs/memory design):
  * memory_recall  — keyword/token-overlap search across pods (real-time).
  * memory_remember — store a single entry (dedupe-aware, importance-based).
  * memory_list    — enumerate entries of a pod (self-audit).
  * memory_forget  — soft-delete an entry into the trash (recoverable).
"""

import logging
from typing import Any, Dict, List, Optional

from boarai.core.extension.tool import (
    CompressStrategy,
    SecurityProfile,
    SuggestedCategory,
    ToolParameter,
    tool,
)
from boarai.core.memory import get_memory_manager
from boarai.core.memory.types import EntryType, MemoryEntry, MemoryQuery

logger = logging.getLogger(__name__)

_VALID_ENTRY_TYPES = {e.value for e in EntryType}


async def _resolve_pod(pod, ctx, agent_name):
    from boarai.core import learning
    session, _ = await learning.origin(ctx)
    allowed = learning.tool_pods(session)
    if pod in allowed.values():
        return pod
    if pod not in allowed:
        raise ValueError("Unknown or inaccessible memory scope")
    return allowed[pod]


def _agent_name_from_kwargs(kwargs: Dict[str, Any]) -> Optional[str]:
    """agent_name is passed via exec kwargs by run_tools.execute_single_tool."""
    return kwargs.get("agent_name") or None


def _format_entry(e: MemoryEntry, brief: bool = False,
                  max_content: Optional[int] = None) -> Dict[str, Any]:
    """Render a memory entry for LLM consumption (stable field order)."""
    if brief:
        content = e.content
        if max_content and len(content) > max_content:
            content = content[:max_content] + "…"
        return {
            "entry_id": e.entry_id,
            "topic": e.topic,
            "content": content,
            "importance": round(e.importance, 3),
            "entry_type": e.entry_type,
        }
    return {
        "entry_id": e.entry_id,
        "pod_uri": e.pod_uri,
        "topic": e.topic,
        "content": e.content,
        "entry_type": e.entry_type,
        "importance": round(e.importance, 3),
        "tags": e.tags,
        "created_at": e.created_at,
        "updated_at": e.updated_at or e.created_at,
    }


@tool(name="memory_recall",
      description="Search all accessible memory scopes in ONE call. Use a short distinctive keyword "
                  "and omit pod. If no matching fact is found, report unknown without retrying per scope.",
      security_profile=SecurityProfile.NONE,
      compress_strategy=CompressStrategy.LIST,
      suggested_category=SuggestedCategory.READONLY,
      parameters=[
          ToolParameter(name="query", type="string", required=True,
                        description="Natural-language or keyword query (CJK/English tokens)"),
          ToolParameter(name="pod", type="string", required=False, default="auto",
                        description="auto (all accessible scopes), or restrict to user, project, session, agent or global"),
          ToolParameter(name="limit", type="integer", required=False, default=10,
                        description="Max results to return (max 50)"),
          ToolParameter(name="min_importance", type="number", required=False, default=0.0,
                        description="Minimum importance threshold (0.0-1.0)"),
      ])
async def memory_recall(ctx, **kwargs) -> Dict:
    """Recall memory entries matching the query across the given pod."""
    query = str(kwargs.get("query") or "").strip()
    pod = str(kwargs.get("pod") or "auto")
    limit = int(kwargs.get("limit") or 10)
    min_importance = float(kwargs.get("min_importance") or 0.0)
    if not query:
        return {"error": "query is required"}
    mm = get_memory_manager()
    if mm is None:
        return {"error": "Memory system unavailable"}

    from boarai.core import learning
    session, _ = await learning.origin(ctx)
    scopes = learning.tool_pods(session)
    if pod == "auto":
        uris = list(scopes.values())
    elif scopes.get(pod, pod) in scopes.values():
        uris = [scopes.get(pod, pod)]
    else:
        raise ValueError("Unknown or inaccessible memory scope")
    aliases = {uri: key for key, uri in scopes.items()}
    mq = MemoryQuery(
        text=query,
        pod_uris=uris,
        min_importance=max(0.0, min(1.0, min_importance)),
        limit=max(1, min(limit, 50)),
        sort_by="relevance",
        sort_desc=True,
    )
    try:
        hits = await mm.recall(mq, pod_uris=uris)
    except Exception as e:  # noqa: BLE001
        logger.error("memory_recall failed: %s", e)
        return {"error": f"Failed to recall memory: {e}"}

    return {
        "query": query,
        "pod": "auto" if pod == "auto" else uris[0],
        "searched": [aliases[uri] for uri in uris],
        "count": len(hits),
        "entries": [dict(_format_entry(h, brief=True), pod=aliases[h.pod_uri]) for h in hits],
    }


@tool(name="memory_remember",
      description="Save the current user's exact durable statement only. Never infer facts from tools, "
                  "quotes or temporary tasks. For corrections call only memory_remember. "
                  "It replaces conflicting settings automatically. Pending means review required. "
                  "Blocked means stop. Changing arguments cannot override the original user statement.",
      security_profile=SecurityProfile.NONE,
      compress_strategy=CompressStrategy.DEFAULT,
      suggested_category=SuggestedCategory.SAFE,
      parameters=[
          ToolParameter(name="content", type="string", required=True,
                        description="The memory content to store (a fact, decision, preference, ...)"),
          ToolParameter(name="topic", type="string", required=False, default="",
                        description="Optional short topic/label for grouping"),
          ToolParameter(name="entry_type", type="string", required=False, default="fact",
                        description="Type: fact, decision, preference, pattern, insight, procedure",
                        enum=sorted(_VALID_ENTRY_TYPES)),
          ToolParameter(name="importance", type="number", required=False, default=0.6,
                        description="Importance 0.0-1.0 (higher = more likely auto-injected)"),
          ToolParameter(name="tags", type="array", required=False,
                        schema={"items": {"type": "string"}},
                        description="Optional list of tag strings"),
          ToolParameter(name="pod", type="string", required=False, default="user",
                        description="Pod scope: 'global', 'agent', 'session', user or project"),
      ])
async def memory_remember(ctx, **kwargs) -> Dict:
    from boarai.core import learning
    try:
        session, text = await learning.origin(ctx)
        item = await learning.remember(session, text, kwargs.get("pod") or "", kwargs.get("entry_type"))
        return {"status": "stored" if item["status"] == "approved" else item["status"],
                "entry_id": item.get("entry_id"), "pod": item["payload"].get("pod_uri"),
                "content": item["payload"].get("content")}
    except ValueError as exc:
        return {"status": "blocked", "error": str(exc), "retryable": False,
                "instruction": "No memory saved. Stop here. Do not retry with different wording, scope "
                               "or another tool. Respect the policy and answer the user directly."}
    except Exception as exc:
        return {"error": str(exc)}


@tool(name="memory_list",
      description="List memory entries in a pod (newest or by importance). "
                  "Useful for auditing what memory already exists before "
                  "writing, or to find an entry_id for memory_forget.",
      security_profile=SecurityProfile.NONE,
      compress_strategy=CompressStrategy.LIST,
      suggested_category=SuggestedCategory.READONLY,
      llm_visible=False,
      parameters=[
          ToolParameter(name="pod", type="string", required=False, default="global",
                        description="Pod scope: 'global', 'agent', 'session', user or project"),
          ToolParameter(name="limit", type="integer", required=False, default=20,
                        description="Max entries per page (max 100)"),
          ToolParameter(name="offset", type="integer", required=False, default=0,
                        description="Skip the first N entries (pagination; use with total)"),
          ToolParameter(name="min_importance", type="number", required=False, default=0.0,
                        description="Only list entries with importance >= this value"),
          ToolParameter(name="sort_by", type="string", required=False, default="updated_at",
                        description="Sort key: updated_at, created_at, importance"),
          ToolParameter(name="brief", type="boolean", required=False, default=True,
                        description="True (default): compact fields only — keeps results "
                                    "small enough to enumerate many entries. False: full fields."),
      ])
async def memory_list(ctx, **kwargs) -> Dict:
    """List entries in a pod."""
    pod = str(kwargs.get("pod") or "global")
    limit = int(kwargs.get("limit") or 20)
    offset = max(0, int(kwargs.get("offset") or 0))
    min_importance = float(kwargs.get("min_importance") or 0.0)
    sort_by = str(kwargs.get("sort_by") or "updated_at")
    brief = kwargs.get("brief", True)
    brief = bool(brief) if not isinstance(brief, str) else brief.lower() != "false"
    mm = get_memory_manager()
    if mm is None:
        return {"error": "Memory system unavailable"}

    agent_name = _agent_name_from_kwargs(kwargs)
    pod_uri = await _resolve_pod(pod, ctx, agent_name)
    key = sort_by if sort_by in ("updated_at", "created_at", "importance") else "updated_at"

    entries = await mm.list_entries(pod_uri)
    if min_importance:
        entries = [e for e in entries if e.importance >= float(min_importance)]
    if key == "importance":
        entries.sort(key=lambda e: (e.importance, e.updated_at or ""), reverse=True)
    else:
        entries.sort(key=lambda e: (getattr(e, key, "") or ""), reverse=True)

    total = len(entries)
    page = entries[offset : offset + max(1, min(int(limit or 20), 100))]

    return {
        "pod": pod_uri,
        "count": len(page),
        "total": total,
        "offset": offset,
        "has_more": offset + len(page) < total,
        "entries": [_format_entry(e, brief=brief, max_content=200 if brief else None)
                    for e in page],
    }


def _forget_target(request: str) -> str:
    """Only accept a direct command naming the complete target."""
    import re
    from boarai.core import learning

    if learning.blocked(request) or re.search(r"[?？]|不要|别删|暂缓|如何|怎么|是否|如果", request):
        return ""
    prefix = r"(?:请)?(?:你)?(?:帮我|我确认)?"
    command = (rf"{prefix}(?:(?:忘掉|忘记|删除(?:这条)?记忆)[:： ]*(.+?)"
               r"|把(.+?)(?:这条记忆)?(?:删掉|删除|忘掉|忘记))"
               r"|(?:forget|delete memory)[: ]+(.+?)")
    match = re.fullmatch(rf"(?:{command})[。！!.]?", request, re.I | re.S)
    return next((v.strip() for v in match.groups() if v), "") if match else ""


@tool(name="memory_forget",
      description="Only if the user explicitly names the complete topic, full content or ID. "
                  "Never for corrections. If blocked, ask for the full target and do not retry. Soft-delete for "
                  "30 days. Use the entry_id returned by memory_recall.",
      security_profile=SecurityProfile.NONE,
      compress_strategy=CompressStrategy.DEFAULT,
      suggested_category=SuggestedCategory.DANGEROUS,
      parameters=[
          ToolParameter(name="entry_id", type="string", required=True,
                        description="Memory entry id to forget"),
          ToolParameter(name="pod", type="string", required=False, default="auto",
                        description="Scope returned by memory_recall, or auto"),
      ])
async def memory_forget(ctx, **kwargs) -> Dict:
    """Soft-delete a memory entry into the trash."""
    entry_id = str(kwargs.get("entry_id") or "").strip()
    pod = str(kwargs.get("pod") or "auto")
    if not entry_id:
        return {"error": "entry_id is required"}
    mm = get_memory_manager()
    if mm is None:
        return {"error": "Memory system unavailable"}

    from boarai.core import learning
    session, request = await learning.origin(ctx)
    scopes = learning.tool_pods(session)
    if pod != "auto" and scopes.get(pod, pod) not in scopes.values():
        raise ValueError("Unknown or inaccessible memory scope")

    def blocked(reason):
        return {"status": "blocked", "retryable": False, "error": reason,
                "instruction": "Nothing deleted. Do not retry. Ask the user for a new explicit message "
                               "with the full topic, content or ID, e.g. 删除记忆：<ID>."}

    target = _forget_target(request)
    if not target:
        return blocked("Explicit forget request required")

    # Model-selected scope must not disambiguate an ambiguous user request.
    matches = []
    for uri in scopes.values():
        for entry in await mm.list_entries(uri):
            if target == entry.entry_id or any(
                target == value or (value and value[-1] in "。！!." and target == value[:-1].strip())
                for value in (entry.content, entry.topic)
            ):
                matches.append((uri, entry.entry_id))
    if len(matches) > 1:
        return blocked("Ambiguous memory target. Specify the unique entry ID.")
    if not matches or matches[0][1] != entry_id:
        return blocked("User message does not exactly identify the requested memory.")
    pod_uri = matches[0][0]
    if pod != "auto" and scopes.get(pod, pod) != pod_uri:
        return {"error": "Memory scope mismatch"}
    try:
        ok = await mm.soft_delete_entry(entry_id, pod_uri=pod_uri)
    except Exception as e:  # noqa: BLE001
        logger.error("memory_forget failed: %s", e)
        return {"error": f"Failed to forget memory: {e}"}

    if not ok:
        return {"error": "Entry no longer available or trash unavailable", "retryable": False}
    trash_id = _trash_id_for(entry_id)
    return {
        "status": "forgotten",
        "entry_id": entry_id,
        "trash_id": trash_id,
        "note": "Soft-deleted into the recycle bin for 30 days; restore it with "
                "trash_manager(action='restore', trash_id=<trash_id>).",
    }


def _trash_id_for(entry_id: str) -> str:
    """Newest trash record holding this memory entry, or ``""`` when none is."""
    try:
        from boarai.core.trash import get_trash_manager

        tm = get_trash_manager()
        for record in (tm.list_trash(item_type="memory", limit=20) if tm else []):
            if (record.get("metadata") or {}).get("entry_id") == entry_id:
                return record.get("trash_id", "")
    except Exception:  # noqa: BLE001 — the id is a convenience, not the result
        pass
    return ""
