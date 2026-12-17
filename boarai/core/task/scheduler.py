"""
Task scheduler for BoarAi.

Checks scheduled tasks periodically and executes them when their
next_run_at time arrives.  Supports:
- "once":     Run at a specific datetime
- "interval": Run every N minutes/hours/days (e.g. "30m", "2h", "7d")
- "cron":     Standard 5-field cron expression (e.g. "0 9 * * 1-5")

New in v2:
- Timezone-aware wall-clock comparisons (via timeutil)
- await execution completion before reschedule (manager.execute_task(wait=True))
- Reschedule on failure (configurable per schedule)
- Retry backoff stays inside the originating execution lifecycle
- Periodic orphan recovery
"""

import asyncio
import logging
from datetime import datetime, timedelta
from typing import Optional, Set

from .manager import get_task_manager
from .status import TaskStatus
from .timeutil import now_for_schedule, to_schedule_wall
from .schedule_expr import interval_delta, next_cron
from boarai.core.runtime import spawn

logger = logging.getLogger(__name__)

CHECK_INTERVAL = 10  # seconds


class TaskScheduler:
    """Background scheduler for cron, interval, and once tasks."""

    def __init__(self) -> None:
        self._task_obj: Optional[asyncio.Task] = None
        self._running = False
        self._executing_tasks: Set[str] = set()
        self._handles: dict[str, asyncio.Task] = {}

    async def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._task_obj = asyncio.create_task(self._run_loop())
        logger.info(f"Task scheduler started (check every {CHECK_INTERVAL}s)")

    async def stop(self) -> None:
        self._running = False
        if self._task_obj and not self._task_obj.done():
            self._task_obj.cancel()
            try:
                await self._task_obj
            except asyncio.CancelledError:
                pass
        manager = get_task_manager()
        for task_id, handle in tuple(self._handles.items()):
            task = await manager.get_task(task_id)
            if task and task.status in (TaskStatus.RUNNING, TaskStatus.QUEUED, TaskStatus.PAUSED):
                if task.status != TaskStatus.PAUSED:
                    await manager.pause_task(task_id)
                handle.cancel()
        if self._handles:
            await asyncio.gather(*tuple(self._handles.values()), return_exceptions=True)
        logger.info("Task scheduler stopped")

    def _launch(self, task_manager, task) -> None:
        self._executing_tasks.add(task.task_id)
        handle = spawn(self._execute_and_reschedule(task_manager, task))
        if handle is not None:
            self._handles[task.task_id] = handle
            handle.add_done_callback(lambda done, tid=task.task_id: self._handles.pop(tid, None)
                                     if self._handles.get(tid) is done else None)

    async def _run_loop(self) -> None:
        cleanup_counter = 0
        while self._running:
            try:
                await self._check_scheduled_tasks()
                cleanup_counter += 1
                if cleanup_counter >= 60:  # every ~10 min
                    cleanup_counter = 0
                    try:
                        await get_task_manager().cleanup_old_tasks(retention_days=7)
                    except Exception as e:
                        logger.warning(f"Scheduler cleanup error: {e}")
            except Exception as e:
                logger.error(f"Scheduler check error: {e}")
            await asyncio.sleep(CHECK_INTERVAL)

    async def _check_scheduled_tasks(self) -> None:
        task_manager = get_task_manager()

        tasks = await task_manager.list_tasks(status=TaskStatus.PENDING, limit=None)

        # Filter out already executing
        tasks = [
            t for t in tasks
            if t.task_id not in task_manager._running_handles
            and t.task_id not in self._executing_tasks
        ]

        due_count = 0
        for task in tasks:
            if not task.schedule or not task.schedule.type:
                continue

            sched = task.schedule
            tz = sched.timezone
            now = now_for_schedule(tz)

            should_execute = False

            # === once ===
            if sched.type == "once" and sched.next_run_at:
                if now >= sched.next_run_at:
                    should_execute = True
                    logger.info(f"Scheduler fires once task {task.task_id}: '{task.title}'")

            # === interval ===
            elif sched.type == "interval" and sched.expression:
                if "@" in sched.expression:
                    try:
                        if not sched.next_run_at:
                            sched.next_run_at = now if sched.run_immediately else next_cron(sched.expression, now)
                            await task_manager._save(task)
                        should_execute = now >= sched.next_run_at
                    except ValueError as e:
                        logger.warning("Invalid periodic expression for %s: %s", task.task_id, e)
                    if should_execute:
                        self._launch(task_manager, task)
                        due_count += 1
                    continue
                delta = self._parse_interval(sched.expression)
                if delta is None:
                    logger.warning(f"Invalid interval expression for {task.task_id}: {sched.expression}")
                    continue

                if not sched.next_run_at:
                    created = to_schedule_wall(task.created_at, tz)
                    sched.next_run_at = created if sched.run_immediately else created + delta
                    await task_manager._save(task)

                if now >= sched.next_run_at:
                    should_execute = True
                    logger.info(
                        f"Scheduler fires interval task {task.task_id}: '{task.title}' "
                        f"(every {sched.expression})"
                    )

            # === cron ===
            elif sched.type == "cron" and sched.expression:
                if not sched.next_run_at:
                    try:
                        sched.next_run_at = next_cron(sched.expression, now)
                        await task_manager._save(task)
                        logger.info(f"Cron task {task.task_id} init, first at {sched.next_run_at}")
                    except Exception as e:
                        logger.error(f"Invalid cron for {task.task_id}: {sched.expression} - {e}")
                        continue

                if now >= sched.next_run_at:
                    should_execute = True
                    logger.info(f"Scheduler fires cron task {task.task_id}: '{task.title}' ({sched.expression})")

            if should_execute:
                self._launch(task_manager, task)
                due_count += 1

        if due_count:
            logger.info(f"Scheduler fired {due_count} due task(s)")

    async def _execute_and_reschedule(self, task_manager, task) -> None:
        """Execute + advance schedule + re-enable."""
        try:
            # Wait for full execution lifecycle (including result)
            await task_manager.execute_task(task.task_id, wait=True, trigger="schedule")

            # Reload fresh
            task = await task_manager.get_task(task.task_id)
            if not task or not task.schedule:
                return

            sched = task.schedule

            # --- Reschedule logic ---
            now = now_for_schedule(sched.timezone)

            # Reschedule next_run_at
            if sched.type == "once":
                return  # one-shot, never rescheduled

            # interval: compute next_run_at AFTER execution (not before)
            if sched.type == "interval" and sched.expression:
                if "@" in sched.expression:
                    sched.next_run_at = next_cron(sched.expression, now)
                else:
                    delta = self._parse_interval(sched.expression)
                    if delta:
                        base = sched.next_run_at or to_schedule_wall(task.created_at, sched.timezone)
                        if base.tzinfo is not None:
                            base = base.replace(tzinfo=None)
                        # Skip missed cycles without a loop for long outages.
                        elapsed = max(timedelta(), now - base)
                        sched.next_run_at = base + delta * (elapsed // delta + 1)

            if sched.type == "cron" and sched.expression:
                try:
                    sched.next_run_at = next_cron(sched.expression, now)
                except Exception:
                    return
            # interval: next_run_at computed above (after execution, catch-up safe)

            # Determine whether to reschedule based on outcome
            if task.status == TaskStatus.COMPLETED:
                sched.consecutive_failures = 0
            elif task.status == TaskStatus.FAILED:
                sched.consecutive_failures += 1
                if sched.max_consecutive_failures > 0 and sched.consecutive_failures >= sched.max_consecutive_failures:
                    logger.warning(f"Task {task.task_id} reached max consecutive failures ({sched.max_consecutive_failures}), stopping")
                    await task_manager._save(task)
                    return
                if not sched.reschedule_on_failure:
                    logger.info(f"Task {task.task_id} reschedule_on_failure=False, stopping")
                    await task_manager._save(task)
                    return
            else:
                return  # Explicit pause/cancel must not re-arm the schedule.

            # Reset to PENDING for next cycle (clear execution state)
            await task_manager.update_task(
                task.task_id,
                status=TaskStatus.PENDING,
                progress=0.0,
                started_at=None,
                completed_at=None,
                result=None,
                error=None,
                retry_count=0,
            )
            await task_manager._save(task)
            logger.info(f"Task {task.task_id} rescheduled to {sched.next_run_at}")

        except Exception as e:
            logger.error(f"Scheduled execution failed for {task.task_id}: {e}", exc_info=True)
        finally:
            self._executing_tasks.discard(task.task_id)

    @staticmethod
    def _parse_interval(expression: str) -> Optional[timedelta]:
        return interval_delta(expression)


# Global singleton
_scheduler: Optional[TaskScheduler] = None


def get_task_scheduler() -> TaskScheduler:
    global _scheduler
    if _scheduler is None:
        _scheduler = TaskScheduler()
    return _scheduler
