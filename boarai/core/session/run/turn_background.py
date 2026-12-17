"""Schedule post-run learning from successful tasks only."""
from __future__ import annotations

import logging

from typing import Any, Optional
from .context_prep import RunContext

logger = logging.getLogger(__name__)



class TurnBackgroundMixin:
    """Background extraction phase of RunExecutor (mixed in via multiple inheritance)."""

    def _schedule_lesson_extraction(
        self,
        session: Any,
        run: Any,
        ctx: Optional[RunContext],
    ) -> None:
        # The run log already retains diagnostics. An unresolved failure is not a lesson.
        return None

    def _schedule_skill_evolution(
        self,
        session: Any,
        run: Any,
        ctx: Optional[RunContext],
        metrics: Any,
    ) -> None:
        """Best-effort: post-run skill self-evolution (create OR reflect)."""
        try:
            from boarai.core.extension.skill.evolution import schedule_skill_evolution

            schedule_skill_evolution(session, run, ctx, metrics)
        except Exception as e:  # noqa: BLE001
            logger.debug("Skill evolution scheduling failed: %s", e)
