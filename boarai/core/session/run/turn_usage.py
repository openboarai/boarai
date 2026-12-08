"""Run usage accounting: per-turn ledger booking + message metadata stamping + budget enforcement.

Token/cache persistence is the usage ledger's job (``_count_turn_usage`` books
one row per LLM turn, live); this module also stamps per-round UI metadata onto
the run's last assistant message and enforces the run budget.
"""
from __future__ import annotations

import logging
import time

from datetime import datetime, timezone
from typing import Any, Dict, Optional
from boarai.core.session.run_models import Run

logger = logging.getLogger(__name__)


class TurnUsageMixin:
    """Usage accounting phase of RunExecutor (mixed in via multiple inheritance)."""

    async def _count_turn_usage(
        self, st: Any, req: Any, tf: Any
    ) -> None:
        """Count this turn once from the LAST usage block and ledger it live.

        A turn whose stream carried NO usage block still books a zero-token
        entry (``usage_reported=false``): one ledger row per API request is
        the contract, and a silent provider must not hide the request.
        """
        run = st.run; session = st.session
        if tf.usage_counted:
            return
        tf.usage_counted = True
        usage = tf.pending_turn_usage or {}
        estimated = False
        if not usage:
            # Relay stayed silent for this stream: fall back to the turn's
            # assembly estimate so the row shows a plausible context size
            # instead of a useless zero (marked estimated, never aggregated).
            te = getattr(req.assembled, "token_estimates", None) or {}
            prompt = (
                int(te.get("total_cached", 0) or 0)
                + int(te.get("total_dynamic", 0) or 0)
                + int(te.get("tools_param", 0) or 0)
            )
            estimated = prompt > 0
        else:
            prompt = int(usage.get("prompt_tokens", 0) or 0)
        cache_read = int(
            usage.get("cached_tokens", 0)
            or usage.get("cache_hit_tokens", 0)
            or usage.get("cache_read_input_tokens", 0)
            or 0
        )
        completion = int(usage.get("completion_tokens", 0) or 0)
        cache_creation = int(
            usage.get("cache_creation_input_tokens", 0) or 0
        )
        if usage:
            agg = getattr(run, "_usage_agg", None) or {
                "turns": 0, "input": 0, "completion": 0,
                "cache_read": 0, "cache_creation": 0, "cost_usd": 0.0,
            }
            run._usage_agg = {
                "turns": agg["turns"] + 1,
                "input": agg["input"] + prompt,
                "completion": agg["completion"] + completion,
                "cache_read": agg.get("cache_read", 0) + cache_read,
                "cache_creation": agg.get("cache_creation", 0) + cache_creation,
                # Reasoning tokens (thinking) so the WebUI can split output
                # into thinking vs reply content.
                "reasoning": (
                    agg.get("reasoning", 0)
                    + int(
                        (usage.get("completion_tokens_details") or {}).get(
                            "reasoning_tokens", 0
                        )
                        or usage.get("reasoning_tokens", 0)
                        or 0
                    )
                ),
                # Only providers that report a cost populate this; the
                # budget's cost limit stays inert otherwise.
                "cost_usd": (
                    float(agg.get("cost_usd", 0.0) or 0.0)
                    + float(usage.get("cost_usd", 0.0) or 0.0)
                ),
            }
        # Per-turn snapshot for the usage ledger: one entry per LLM API
        # request, stamped with this turn's own model/tokens/timestamp.
        turn_usages = getattr(run, "_turn_usages", None)
        if turn_usages is None:
            turn_usages = []
            run._turn_usages = turn_usages
        turn_usages.append({
            "ts": time.time(),
            "model": req.resolved_model or "",
            "input_tokens": prompt,
            "completion_tokens": completion,
            "cache_read_tokens": cache_read,
            "cache_creation_tokens": cache_creation,
        })
        # LIVE ledger write: visible on the dashboard while the run is still
        # going; run finalize never re-writes per-turn entries.
        from boarai.core.session.usage_ledger import get_usage_ledger

        await get_usage_ledger().record({
            "ts": datetime.now(timezone.utc).isoformat(),
            "run_id": f"{run.run_id}#t{len(turn_usages) - 1}",
            "session_id": run.session_id,
            "session_title": getattr(session, "title", "") or "",
            "agent_name": getattr(session, "agent_name", "") or "default",
            "model": req.resolved_model or st.model or "unknown",
            "input_tokens": prompt,
            "completion_tokens": completion,
            "cache_read_tokens": cache_read,
            "cache_creation_tokens": cache_creation,
            "context_tokens": prompt,
            "turns": 1,
            "usage_reported": bool(usage),
            "estimated": estimated,
            "status": "turn",
        })
        # Live sidebar/toolbar counters: push the cumulative run usage as this
        # turn completes (WS "usage" frame + run.usage event).
        if getattr(run, "_usage_agg", None):
            await self._broadcaster.broadcast_usage(run, run._usage_agg)

    async def _record_run_cache_usage(
        self,
        run: Run,
        session: Any,
        model: Optional[str],
        full_content: str,
        token_estimates: Any = None,
        status: str = "completed",
    ) -> None:
        """Stamp this run's consumption onto its last assistant message."""
        if not session:
            return
        if getattr(run, "_usage_recorded", False):
            logger.warning(
                "Run %s: usage already recorded for this run; skipping duplicate (%s)",
                run.run_id, status,
            )
            return
        run._usage_recorded = True
        try:
            agg = getattr(run, "_usage_agg", None) or {}
            turn_usages = getattr(run, "_turn_usages", None) or []
            run_input = int(agg.get("input", 0) or 0)
            run_output = int(agg.get("completion", 0) or 0)
            # Silent run (relay reported no usage at all): fall back to the
            # per-turn assembly estimates for the UI stamp only — the ledger
            # rows already carry their own estimated flag.
            stamp_estimated = False
            if not run_input and turn_usages:
                est_input = sum(
                    int(t.get("input_tokens", 0) or 0) for t in turn_usages
                )
                if est_input > 0:
                    run_input = est_input
                    stamp_estimated = True
            # Per-round UI stats: stamp this run's consumption + wall-clock
            # span onto its last assistant message so the WebUI can render
            # "tokens · duration" chips per round without extra API calls.
            # The turn-0 layer estimates ride along: they are the data source
            # for the context popover's layer breakdown (session row →
            # activeSession.token_estimates → layerBreakdown).
            self._stamp_run_usage_meta(
                session,
                run,
                {
                    "input": run_input,
                    "output": run_output,
                    "cache_read": int(agg.get("cache_read", 0) or 0),
                    "cache_creation": int(agg.get("cache_creation", 0) or 0),
                    "reasoning": int(agg.get("reasoning", 0) or 0),
                    "estimated": stamp_estimated,
                },
                token_estimates=token_estimates,
            )
            await self._cfg.save_session(run.session_id)
        except Exception as e:  # noqa: BLE001
            logger.warning(
                "Failed to record cache usage for run %s: %s", run.run_id, e
            )

    @staticmethod
    def _stamp_run_usage_meta(
        session: Any, run: Run, usage: Dict[str, int],
        token_estimates: Any = None,
    ) -> None:
        """Persist run_id / token breakdown / start-finish epoch on the run's last assistant message metadata."""
        if not session or not getattr(session, "messages", None):
            return
        for msg in reversed(session.messages):
            if msg.role != "assistant":
                continue
            meta = dict(msg.metadata or {})
            meta["run_id"] = run.run_id
            meta["run_usage"] = dict(usage)
            if token_estimates:
                meta["token_estimates"] = dict(token_estimates)
            meta["run_started_at"] = float(getattr(run, "created_at", 0) or 0)
            meta["run_finished_at"] = time.time()
            msg.metadata = meta
            break

    async def _apply_budget(self, st: Any) -> Any:
        """Enforce the run budget from the usage aggregated so far."""
        from .loop_config import LoopStep
        from .termination import TerminateKind, budget_ratio, decide_after_usage

        if getattr(st, "term_cfg", None) is None or getattr(st, "turn_state", None) is None:
            return LoopStep.FALLTHROUGH
        agg = getattr(st.run, "_usage_agg", None) or {}
        ts = st.turn_state
        ts.input_tokens_total = int(agg.get("input", 0) or 0)
        ts.output_tokens_total = int(agg.get("completion", 0) or 0)
        ts.cost_usd_total = float(agg.get("cost_usd", 0.0) or 0.0)

        cfg = st.term_cfg
        ratio = budget_ratio(ts, cfg)
        if ratio > 0:
            # Snapshot for the API: "used / limit" plus why it stopped.
            st.run._budget = {
                "input_tokens": ts.input_tokens_total,
                "output_tokens": ts.output_tokens_total,
                "cost_usd": round(ts.cost_usd_total, 6),
                "limit_input_tokens": cfg.max_input_tokens,
                "limit_total_tokens": cfg.max_total_tokens,
                "limit_cost_usd": cfg.max_cost_usd,
                "soft_ratio": cfg.budget_soft_ratio,
                "ratio": round(ratio, 4),
                "exhausted": ratio >= 1.0,
            }

        if (
            cfg.max_cost_usd > 0
            and ts.cost_usd_total <= 0
            and ts.input_tokens_total > 0
            and not getattr(st, "_cost_budget_warned", False)
        ):
            st._cost_budget_warned = True
            logger.warning(
                "Run %s: max_cost_usd is configured but the provider reports no "
                "cost; the cost budget is inert (token budgets still apply)",
                st.run.run_id,
            )

        action = decide_after_usage(ts, cfg)
        if action.kind is TerminateKind.ABORT:
            st.metrics.finish_reason = action.reason or "budget"
            logger.warning(
                "Run %s: budget exhausted (input=%s output=%s); aborting",
                st.run.run_id, ts.input_tokens_total, ts.output_tokens_total,
            )
            return LoopStep.BREAK
        if action.kind is TerminateKind.FORCE_FINAL_TEXT:
            st.pending_inject = action.inject_message or ""
            # Same trade as force_final: keep the schemas on the wire so the
            # prefix cache stays intact, but never execute another tool.
            st.tools_enabled = False
            st.wire_tools = True
            if st.turn_budget <= st.turn:
                st.turn_budget = st.turn + 1
            logger.warning(
                "Run %s: budget soft limit reached (input=%s); forcing a final answer",
                st.run.run_id, ts.input_tokens_total,
            )
        return LoopStep.FALLTHROUGH
