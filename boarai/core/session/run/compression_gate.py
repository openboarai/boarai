"""Idle compression gate: threshold, compress, create_run race guard."""
from __future__ import annotations

import asyncio
import logging
import time
from typing import Any, Callable, Dict, List, Optional, Set

from boarai.core.extension import get_extension_manager, get_tool_registry
from boarai.core.prompt import InsertThenCompress, get_idle_timer, get_prompt_assembler
from boarai.core.session.thinking import safe_compress

logger = logging.getLogger(__name__)


class CompressionGate:
    """Owns idle timer arm/cancel and compress-vs-create race guard."""

    def __init__(
        self,
        active_run_predicate: Optional[Callable[[str], bool]] = None,
    ) -> None:
        self._compressor = InsertThenCompress()
        self._idle_timer = get_idle_timer()
        self._compressing_sessions: Set[str] = set()
        # Strong refs to compression tasks: a fire-and-forget task with no
        # reference can be GC'd mid-await (CPython asyncio caveat).
        self._compress_tasks: Set["asyncio.Task"] = set()
        self._sm: Optional[Any] = None
        self._llm_svc: Optional[Any] = None
        # RunManager injects its registry lookup here so this module never
        # imports run_manager back (that cycle used to be broken with a lazy
        # import inside _has_active_run).
        self._active_run_predicate = active_run_predicate

    def _has_active_run(self, session_id: str) -> bool:
        """Whether a QUEUED/RUNNING run exists for this session."""
        if self._active_run_predicate is not None:
            try:
                return bool(self._active_run_predicate(session_id))
            except Exception as e:  # noqa: BLE001
                # Failing safe here means "skip compression". Silent, that
                # lets a session grow until the provider overflows with no
                # trace of why the gate never fired.
                logger.warning(
                    "Active-run probe for session %s raised (%s); treating the "
                    "session as busy and skipping compression. A repeat of this "
                    "means the session grows until the provider rejects it — "
                    "check the injected registry predicate.",
                    session_id,
                    e,
                )
                return True
        try:
            from boarai.core.session.run_manager import get_run_manager

            return (
                get_run_manager().get_active_run_for_session(session_id)
                is not None
            )
        except Exception:  # noqa: BLE001
            return False

    @property
    def _session_manager(self) -> Any:
        if self._sm is None:
            from boarai.core.session.manager import get_session_manager

            self._sm = get_session_manager()
        return self._sm

    @property
    def _llm(self) -> Any:
        if self._llm_svc is None:
            from boarai.core.llm import get_llm_service

            self._llm_svc = get_llm_service()
        return self._llm_svc

    def _chunks_dir(self, session_id: str) -> Any:
        """Path to session chunk archive dir (.boarai/sessions/{id}/chunks)."""
        from pathlib import Path

        storage = getattr(self._session_manager, "_storage", None)
        base = getattr(storage, "_storage_path", None)
        if not base:
            from boarai.core.runtime import get_data_dir

            base = get_data_dir() / "sessions"
        return Path(base) / session_id / "chunks"

    async def _archive_chunk(self, session_id: str,
                             messages: List[Dict[str, Any]]) -> List[str]:
        """Archive raw messages into chunk .md files (≤50 messages each)."""
        from datetime import datetime

        non_sys = [m for m in messages if m.get("role") != "system"]
        if not non_sys:
            return []
        chunks_dir = self._chunks_dir(session_id)
        await asyncio.to_thread(chunks_dir.mkdir, parents=True, exist_ok=True)

        # Next chunk index = max existing + 1 (len-based naming would
        # overwrite chunks if any were ever removed).
        existing = []
        try:
            existing = [p for p in chunks_dir.iterdir()
                        if p.suffix == ".md" and p.name.startswith("chunk-")]
        except Exception:
            existing = []
        idx = 0
        for p in existing:
            try:
                idx = max(idx, int(p.stem.split("-")[1]))
            except (IndexError, ValueError):
                continue

        written: List[str] = []
        per_file = 50  # spec: single chunk ≤50 messages
        for offset in range(0, len(non_sys), per_file):
            idx += 1
            fname = f"chunk-{idx:03d}.md"
            path = chunks_dir / fname
            lines = [f"# Chunk {idx} — archived on "
                     f"{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
                     ""]
            for m in non_sys[offset : offset + per_file]:
                role = m.get("role", "")
                content = str(m.get("content", ""))[:2000]
                if content:
                    lines.append(f"## {role}")
                    lines.append(content)
                    lines.append("")
                if m.get("tool_calls"):
                    for tc in m.get("tool_calls", []):
                        fn = tc.get("function", {}).get("name", "")
                        args = str(tc.get("function", {}).get("arguments", ""))[:500]
                        if fn:
                            lines.append(f"### tool_call: {fn}")
                            if args:
                                lines.append(f"```\n{args}\n```")
                                lines.append("")
            body = "\n".join(lines)
            try:
                await asyncio.to_thread(path.write_text, body, encoding="utf-8")
                written.append(fname)
            except Exception as e:
                logger.warning("Failed to write chunk %s: %s", path, e)

        if written:
            def _mark_chunk() -> None:
                from boarai.core.runtime.artifact_mark import (
                    fingerprint_path, write_mark,
                )

                for fname in written:
                    p = chunks_dir / fname
                    write_mark(
                        "chunk", str(p), run_id=session_id,
                        output_fp=fingerprint_path(p),
                    )

            try:
                await asyncio.to_thread(_mark_chunk)
            except Exception:  # noqa: BLE001 — bookkeeping only
                pass
        return written

    def _build_chunk_index(self, session_id: str) -> str:
        """Build a Previous-chunks index block for the summary (v1.5)."""
        chunks_dir = self._chunks_dir(session_id)
        try:
            files = sorted(
                (p for p in chunks_dir.iterdir()
                 if p.suffix == ".md" and p.name.startswith("chunk-")),
                key=lambda p: p.name,
                reverse=True,
            )
        except Exception:
            files = []
        if not files:
            return ""
        lines = ["", "Previous chunks (newest first):"]
        for p in files[:10]:
            lines.append(f"- `{p.name}`")
        if len(files) > 10:
            lines.append(f"- ...and {len(files) - 10} older chunks")
        lines.append("Use file_read on a chunk to recall details.")
        return "\n".join(lines)

    def cancel_timer(self, session_id: str) -> None:
        self._idle_timer.cancel(session_id)

    def arm_after_run(self, session_id: str) -> None:
        self._idle_timer.start(session_id, self.on_idle_compress)

    async def wait_ready(self, session_id: str, timeout: float = 30.0) -> None:
        if session_id not in self._compressing_sessions:
            return
        logger.info(
            "Session %s is being compressed, waiting before creating run",
            session_id,
        )
        deadline = time.time() + timeout
        while session_id in self._compressing_sessions:
            if time.time() > deadline:
                logger.warning(
                    "Timeout waiting for compression on session %s", session_id
                )
                break
            await asyncio.sleep(0.2)

    async def on_idle_compress(
        self, session_id: str, force: bool = False,
    ) -> None:
        """Timer callback — run compression as an INDEPENDENT task.

        ``force=True`` (manual API trigger) skips the usage-threshold check
        but still honours the active-run guard; the spawned task is awaited
        so callers observe the real outcome.
        """
        if session_id in self._compressing_sessions:
            return
        if self._has_active_run(session_id):
            logger.debug("Compress skipped for %s: run active", session_id)
            return
        if not force and not await self._should_compress_by_threshold(session_id):
            return

        self._compressing_sessions.add(session_id)
        task = asyncio.create_task(self._run_compress(session_id))
        self._compress_tasks.add(task)
        task.add_done_callback(self._compress_tasks.discard)
        await task

    async def _run_compress(self, session_id: str) -> None:
        try:
            try:
                await self._do_compress(session_id)
            finally:
                self._compressing_sessions.discard(session_id)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            # Reaching this point means even the deterministic fallback did not
            # run (session I/O or rendering itself broke). An uncompressed session
            # runs until the provider overflows, so leave a traceable stack
            # instead of a single message line.
            logger.error(
                "Idle compress failed for session %s: %s",
                session_id,
                e,
                exc_info=True,
            )
            # Re-arm the idle timer: arm_after_run only fires at run end, so
            # without this a failed compression would never be retried and the
            # session would grow until the provider rejects it.
            self.arm_after_run(session_id)

    async def _should_compress_by_threshold(self, session_id: str) -> bool:
        session = await self._session_manager.get_session(session_id)
        if not session:
            logger.warning("Threshold check: session %s not found", session_id)
            return False

        usage = 0
        try:
            from boarai.core.api.monitoring import compute_session_usage

            usage = (await compute_session_usage(session_id)).get(
                "context_usage", 0
            )
        except Exception as e:  # noqa: BLE001 — ledger unavailable: skip gate
            logger.debug("Threshold check: ledger usage read failed: %s", e)

        if usage <= 0:
            logger.debug(
                "Threshold check: session %s has 0 context usage, skip", session_id
            )
            return False

        context_window = 128000
        try:
            from boarai.core.prompt.context_detector import detect_context_window

            from boarai.core.llm import get_llm_manager

            context_window = detect_context_window(
                model=get_llm_manager().resolve_session_model(session.model),
                provider="",
            )
        except Exception as e:
            logger.debug("Context window detection failed for threshold check: %s", e)

        ratio = usage / max(context_window, 1)

        threshold = 0.70
        try:
            from boarai.core.config import get_config_parser

            cp = get_config_parser()
            if cp and cp._config and hasattr(cp._config, "session"):
                threshold = cp._config.session.compression_threshold
        except Exception as e:
            logger.debug("Failed to read compression_threshold from config: %s", e)

        if ratio < threshold:
            logger.info(
                "Compress skipped for %s: %s/%s (%.0f%%) < threshold (%.0f%%)",
                session_id,
                usage,
                context_window,
                ratio * 100,
                threshold * 100,
            )
            return False

        logger.info(
            "Compress triggered for %s: %s/%s (%.0f%%) >= threshold (%.0f%%)",
            session_id,
            usage,
            context_window,
            ratio * 100,
            threshold * 100,
        )
        return True

    # --- Two-level compression fallback ---
    #
    # Compression is the only defence against context overflow. Failing
    # silently means the session runs until the provider errors out, with no
    # clue for the user or the logs. Two levels degrade in order, and each
    # one leaves a trace:
    #   1. LLM summary (safe_compress retries the same model internally)
    #   2. deterministic summary with no LLM (tool_result_trimmer pruning +
    #      render_summary)

    async def _compress_llm(
        self,
        session_id: str,
        session_raw: List[Dict[str, Any]],
        zone1_zone2: List[Dict[str, str]],
        memory_context: Dict[str, str],
        task_context: Dict[str, Any],
        previous_summary: str = "",
    ) -> Optional[Dict[str, Any]]:
        """Level 1: LLM summary; safe_compress already retries internally."""
        return await safe_compress(
            compressor=self._compressor,
            session_messages=session_raw,
            zone1_zone2=zone1_zone2,
            llm_service=self._llm,
            memory_context=memory_context,
            task_context=task_context,
            previous_summary=previous_summary,
        )

    RECENT_SECTION = "══ RECENT TURNS ══"
    """Header of the digest block a deterministic fallback appends."""

    @staticmethod
    def _strip_chunk_index(summary: str) -> str:
        """Drop the trailing Previous-chunks block (it is re-added per commit)."""
        marker = "\nPrevious chunks (newest first):"
        at = summary.find(marker)
        return summary[:at].rstrip() if at != -1 else summary.rstrip()

    def _deterministic_digest(self, session_raw: List[Dict[str, Any]],
                              max_items: int = 40, max_item_chars: int = 400) -> str:
        """Bounded literal digest of a message window (tools + user/assistant text)."""
        from boarai.core.prompt.tool_result_trimmer import trim

        lines: List[str] = []
        tool_names: List[str] = []
        for m in session_raw:
            for tc in m.get("tool_calls") or []:
                fn = (tc.get("function") or {}).get("name", "") if isinstance(tc, dict) else ""
                if fn and fn not in tool_names:
                    tool_names.append(fn)
            role = m.get("role", "")
            if role not in ("user", "assistant"):
                continue
            content = str(m.get("content", "") or "").strip()
            if not content or len(lines) >= max_items:
                continue
            label = "User" if role == "user" else "Assistant"
            lines.append(f"- {label}: {trim(content)[:max_item_chars]}")
        parts: List[str] = []
        if tool_names:
            parts.append("Tools used: " + ", ".join(tool_names[:20]))
        parts.extend(lines)
        return "\n".join(parts) or "(no textual content to summarize)"

    def _deterministic_summary_text(
        self,
        session_raw: List[Dict[str, Any]],
        task_context: Dict[str, Any],
        previous_summary: str = "",
    ) -> str:
        """Level 2: deterministic summary with no LLM involved.

        With a previous summary the result is cumulative: everything the old
        summary covered is kept and the new window is appended as a digest
        block. Without one (first compression) the whole window is digested.
        """
        if not previous_summary:
            data: Dict[str, Any] = {
                "new_background": (
                    "[deterministic fallback — LLM summarization was unavailable; this "
                    "digest lists only what was literally present in the transcript, so "
                    "a topic missing here is not evidence it did not happen]\n"
                    + self._deterministic_digest(session_raw)
                ),
                "new_decisions": "",
                "new_preferences": "",
                "referenced_files": "",
                "updated_task": self._task_snapshot(task_context),
            }
            return self._compressor.render_summary(data)

        base = self._strip_chunk_index(previous_summary)
        # Keep the merged text bounded: drop the OLDEST digest blocks first.
        head, *older = base.split(f"\n{self.RECENT_SECTION}")
        kept: List[str] = []
        size = len(head)
        for block in reversed(older):
            if size + len(block) > 16_000:
                break
            kept.insert(0, block)
            size += len(block)
        parts = ["\n".join([head] + kept).rstrip()]
        snapshot = self._task_snapshot(task_context)
        if snapshot:
            parts += ["", "══ TASK SNAPSHOT (current) ══"]
            if snapshot.get("goal"):
                parts.append(f"Goal: {snapshot['goal']}")
            if snapshot.get("current_step"):
                parts.append(f"Step: {snapshot['current_step']}")
        parts += ["", self.RECENT_SECTION]
        parts.append(
            "[deterministic fallback — LLM summarization was unavailable for these "
            "turns; they are listed literally below]"
        )
        parts.append(self._deterministic_digest(session_raw, max_items=20, max_item_chars=300))
        parts.append("")
        return "\n".join(parts)

    @staticmethod
    def _task_snapshot(task_context: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Current TaskState as the summary's archived-task block, if any."""
        ts_goal = str(task_context.get("goal", "") or "").strip()
        ts_step = str(task_context.get("current_step", "") or "").strip()
        ts_files = list(task_context.get("working_files", []) or [])
        if not (ts_goal or ts_step or ts_files):
            return None
        return {
            "goal": ts_goal,
            "current_step": ts_step,
            "working_files": ts_files,
            "decisions": [],
            "completed": [],
            "is_blocked": bool(task_context.get("is_blocked", False)),
        }

    async def _project_attachments_for_compress(
        self, session_id: str, attachments: List[Dict[str, Any]]
    ) -> str:
        """Text projection of attachments for the compression selection."""
        from boarai.core.session import attachments as _att

        notes: List[str] = []
        for att in attachments or []:
            if not isinstance(att, dict):
                continue
            name = att.get("name") or att.get("stored_name") or "attachment"
            stored = _att.sanitize_filename(att.get("stored_name") or "")
            path = _att.resolve_attachment_path(session_id, stored) if stored else None
            if (att.get("kind") or "") == "image":
                desc = await _att.sidecar_describe(path) if path is not None else None
                if desc:
                    notes.append(f"[Image: {name}]\n{desc}\n[/Image]")
                elif path is not None:
                    notes.append(f"[Image: {name} — readable at {path}]")
            elif path is not None:
                notes.append(f"[Attachment: {name} — readable at {path}]")
        if not notes:
            return ""
        return "\n\n" + "\n\n".join(notes)

    async def _load_contexts(
        self, session_id: str,
    ) -> tuple:
        """Memory + task context for the compression instruction."""
        memory_context: Dict[str, str] = {}
        try:
            from boarai.core.memory import get_memory_manager
            from boarai.core.memory.types import MemoryQuery

            mm = get_memory_manager()
            if mm:
                for field, etype in [
                    ("decisions", "decision"),
                    ("preferences", "preference"),
                    ("environment", "fact"),
                ]:
                    results = await mm.recall(
                        MemoryQuery(
                            entry_type=etype,
                            limit=5,
                            min_importance=0.5,
                        ),
                        pod_uris=["pod://global"],
                    )
                    memory_context[field] = self._fmt_memory_list(results)
        except Exception as e:
            logger.debug("Memory context load skipped: %s", e)

        task_context: Dict[str, Any] = {}
        try:
            from boarai.core.prompt.task_state import get_task_state_manager

            tsm = get_task_state_manager()
            ts = await asyncio.to_thread(tsm.load, session_id)
            task_context = {
                "goal": ts.goal,
                "current_step": ts.current_step,
                "working_files": ts.working_files,
                "is_blocked": bool(ts.open_questions),
            }
        except Exception as e:
            logger.debug("TaskState load skipped: %s", e)

        return memory_context, task_context

    async def _build_compression_input(
        self,
        session_raw: List[Dict[str, Any]],
        msg_objects: List[Any],
        session_id: str,
    ) -> List[Dict[str, Any]]:
        """Project pre-captured session messages into the compression selection.

        Attachments (multimodal overhaul P4c) are projected to text handles;
        without it the trim below would silently forget every attachment once
        the owning messages leave history.  ``session_raw`` / ``msg_objects``
        must be captured in the same synchronous pass so they stay consistent
        across the awaits inside attachment projection.
        """
        summary_raw = []
        for entry, m in zip(session_raw, msg_objects):
            entry = dict(entry)
            atts = (
                (m.metadata or {}).get("attachments") if m.role == "user" else None
            )
            if atts:
                projection = await self._project_attachments_for_compress(
                    session_id, atts
                )
                if projection:
                    entry["content"] = (
                        (entry.get("content") or "") + projection
                        if entry.get("content")
                        else projection.strip()
                    )
            summary_raw.append(entry)
        return summary_raw

    async def _summarize(
        self,
        session_id: str,
        session,
        summary_raw: List[Dict[str, Any]],
        zone1_zone2: List[Dict[str, str]],
        memory_context: Dict[str, str],
        task_context: Dict[str, Any],
        previous_summary: str = "",
    ) -> tuple:
        """Run the LLM summary with deterministic fallback; return (text, result)."""
        result = await self._compress_llm(
            session_id,
            summary_raw,
            zone1_zone2,
            memory_context,
            task_context,
            previous_summary=previous_summary,
        )

        summary_text = (result or {}).get("summary", "") or ""
        if not summary_text:
            # Level 2: deterministic fallback. Compression never fails silently —
            # the context must be cut down, or the session runs until the provider
            # overflows and the user is left without a visible cause.
            summary_text = self._deterministic_summary_text(
                summary_raw, task_context, previous_summary=previous_summary,
            )
            logger.error(
                "Compress for %s: LLM summary failed; used deterministic "
                "digest of %s messages",
                session_id,
                len(summary_raw),
            )
        return summary_text, result

    async def _do_compress(self, session_id: str) -> None:
        session = await self._session_manager.get_session(session_id)
        if not session:
            logger.warning("Compress: session %s not found", session_id)
            return
        if len(session.messages) < 4:
            logger.warning(
                "Compress: session %s has only %s messages (< 4)",
                session_id,
                len(session.messages),
            )
            return

        assembler = get_prompt_assembler()
        ext_mgr = get_extension_manager()
        tool_reg = get_tool_registry()
        assembled = assembler.assemble_messages(
            user_input="",
            session_messages=[],
            session_id=session_id,
            extension_manager=ext_mgr,
            tool_registry=tool_reg,
        )
        zone1_zone2 = list(assembled.messages)

        # Boundary projection: only messages between the previous boundary and
        # the new one are folded into the summary. Everything is kept on disk.
        new_boundary = session.resolve_boundary()
        window = session.compression_window(new_boundary)
        if not window:
            logger.info(
                "Compress skipped for %s: no new messages since boundary %s",
                session_id, session.compact_boundary_seq,
            )
            return

        # Capture raw entries + message objects in ONE synchronous pass so
        # they stay consistent across the awaits below (chunk write, LLM call).
        session_raw: List[Dict[str, Any]] = []
        msg_objects: List[Any] = []
        for m in window:
            entry: Dict[str, Any] = {"role": m.role, "content": m.content}
            if m.tool_calls:
                entry["tool_calls"] = m.tool_calls
            if m.role == "tool":
                entry["tool_call_id"] = m.tool_call_id or ""
            elif m.tool_call_id:
                entry["tool_call_id"] = m.tool_call_id
            session_raw.append(entry)
            msg_objects.append(m)

        non_sys = sum(1 for m in session_raw if m.get("role") != "system")

        # Chunk archive: persist the folded window so details stay recallable
        # via file_read. The durable journal already keeps every message —
        # the .md chunks are a human-readable recall surface.
        await self._archive_chunk(session_id, session_raw)

        summary_raw = await self._build_compression_input(
            session_raw, msg_objects, session_id,
        )

        logger.info(
            "Idle compress: session %s (%s msgs to fold -> boundary %s, "
            "%s non-system)",
            session_id,
            len(session_raw),
            new_boundary,
            non_sys,
        )

        memory_context, task_context = await self._load_contexts(session_id)
        summary_text, result = await self._summarize(
            session_id,
            session,
            summary_raw,
            zone1_zone2,
            memory_context,
            task_context,
            previous_summary=session.compressed_summary or "",
        )

        # v1.5: append a Previous-chunks index so the summary knows where the
        # archived raw history lives (Clacky-style, keeps prompt non-bloated).
        chunk_index = self._build_chunk_index(session_id)
        if chunk_index:
            summary_text = summary_text + "\n" + chunk_index

        # A run may have started while the summary LLM call was in flight —
        # mutating session.messages now would invalidate the executor's
        # message indices. Abort BEFORE any commit.
        if self._has_active_run(session_id):
            logger.info(
                "Compress aborted for %s: run became active during summary",
                session_id,
            )
            return

        # Commit: append the cumulative summary and advance the boundary.
        # The durable history is untouched — only the model-visible
        # projection (Session.llm_projection) shrinks.
        session.append_summary(summary_text, new_boundary)

        # Ledger the compression call AND the estimated next-request size so
        # the dashboard context bar updates immediately (the next real request
        # overwrites the estimate with the provider-reported measurement).
        estimated_next = 0
        try:
            estimated_next = await asyncio.to_thread(
                self._estimate_next_context,
                zone1_zone2, summary_raw, session.llm_projection(),
                (result or {}).get("_usage") or {},
            )
        except Exception:  # noqa: BLE001 — estimate is best-effort
            estimated_next = 0
        try:
            from boarai.core.session.usage_ledger import get_usage_ledger

            await get_usage_ledger().record_side_usage(
                (result or {}).get("_usage") or {},
                kind="compression",
                model=(result or {}).get("_model") or "unknown",
                session_id=session_id,
                session_title=getattr(session, "title", "") or "",
                agent_name=getattr(session, "agent_name", "") or "default",
                context_tokens=estimated_next,
            )
        except Exception as e:  # noqa: BLE001
            logger.debug("Compression usage ledger skipped: %s", e)

        # Notify subscribers (EventBus + WS) so the UI refreshes its context
        # bar without waiting for the next run. HTTP-only ops have no WS view;
        # compression is a state change the session page must observe.
        await self._publish_compressed(session_id, estimated_next)

        # TaskState merge runs AFTER the abort check so a run that started
        # mid-summary never sees a half-committed compression side-effect.
        ts_data = (result or {}).get("updated_task")
        if ts_data:
            try:
                from boarai.core.prompt.task_state import get_task_state_manager

                tsm = get_task_state_manager()
                existing = await asyncio.to_thread(tsm.load, session_id)
                existing.goal = ts_data.get("goal") or existing.goal
                existing.current_step = (
                    ts_data.get("current_step") or existing.current_step
                )
                existing.working_files = list(
                    set(existing.working_files + ts_data.get("working_files", []))
                )
                existing.decisions = list(
                    set(existing.decisions + ts_data.get("decisions", []))
                )
                existing.completed = list(
                    set(existing.completed + ts_data.get("completed", []))
                )
                await asyncio.to_thread(tsm.save, session_id, existing)
            except Exception as e:
                logger.debug("TaskState merge skipped: %s", e)

        await self._session_manager.save_session(session_id)
        logger.info(
            "Idle compress complete: %s, %s -> %s msgs",
            session_id,
            len(session_raw),
            len(session.messages),
        )

    def _estimate_next_context(
        self,
        zone1_zone2: List[Dict[str, Any]],
        summary_raw: List[Dict[str, Any]],
        projection: List[Any],
        usage: Dict[str, Any],
    ) -> int:
        """Estimated prompt size of the NEXT request, after compression.

        The local tokenizer is not the model's: for CJK-heavy history it
        counts far fewer tokens than the provider bills. The compression call
        itself was just measured by the provider, so its reported prompt
        size over the local count of the very same input calibrates the
        ratio, which is then applied to the post-compression projection.
        """
        from boarai.core.prompt.token_counter import count_tokens

        static = sum(count_tokens(str(m.get("content", ""))) for m in zone1_zone2)
        static += count_tokens(self._compressor._compress_instruction)
        folded = sum(count_tokens(str(m.get("content", ""))) for m in summary_raw)
        visible = sum(count_tokens(m.content or "") for m in projection)
        measured = int(usage.get("prompt_tokens", 0) or 0)
        local_call = static + folded
        scale = (
            measured / local_call
            if measured > 0 and local_call > 0 else 1.0
        )
        scale = min(max(scale, 1.0), 4.0)
        return int((static + visible) * scale)

    async def _publish_compressed(self, session_id: str,
                                  estimated_next: int) -> None:
        """Emit prompt.compressed on the event bus and mirror it to WS clients."""
        payload = {
            "session_id": session_id,
            "estimated_context_tokens": estimated_next,
        }
        try:
            from boarai.core.event.bus import publish_event
            from boarai.core.event.types import EventType

            await publish_event(
                EventType.PROMPT_COMPRESSED, payload, source="compression_gate",
            )
        except Exception as e:  # noqa: BLE001
            logger.debug("prompt.compressed event publish skipped: %s", e)
        try:
            from boarai.core.api import get_session_api_handler

            handler = get_session_api_handler()
            if handler:
                # Session state goes to session subscribers only.
                await handler._broadcast_to_session(
                    session_id, "prompt.compressed", payload,
                )
        except Exception as e:  # noqa: BLE001
            logger.debug("prompt.compressed WS broadcast skipped: %s", e)

    @staticmethod
    def _fmt_memory_list(items: List) -> str:
        if not items:
            return "none"
        parts = []
        for i in items[:5]:
            content = getattr(i, "content", None)
            if content is None and isinstance(i, dict):
                content = i.get("content", str(i))
            parts.append(str(content)[:80])
        return ", ".join(parts)

    @staticmethod
    def _ensure_tool_pairs(messages: List) -> List:
        if not messages:
            return messages
        tool_call_ids = set()
        tool_result_ids = set()
        for m in messages:
            tc = getattr(m, "tool_calls", None) or []
            if tc:
                for tc_item in tc:
                    if isinstance(tc_item, dict):
                        tool_call_ids.add(tc_item.get("id", ""))
            tid = getattr(m, "tool_call_id", None)
            if tid:
                tool_result_ids.add(tid)
        orphan_call_ids = tool_call_ids - tool_result_ids
        orphan_result_ids = tool_result_ids - tool_call_ids
        if not orphan_call_ids and not orphan_result_ids:
            return messages
        filtered = []
        for m in messages:
            tc = getattr(m, "tool_calls", None) or []
            tid = getattr(m, "tool_call_id", None)
            if tc and any(
                item.get("id", "") in orphan_call_ids
                for item in tc
                if isinstance(item, dict)
            ):
                continue
            if tid and tid in orphan_result_ids:
                continue
            filtered.append(m)
        return filtered

    # (_ensure_last_user_anchor removed: it was a no-op. Requests that would
    # end on a bare assistant message (reuse-last-user retries) are handled at
    # the executor level with a transient RETRY_NUDGE user message instead —
    # persisted history must not be reshaped to satisfy one provider call.)
