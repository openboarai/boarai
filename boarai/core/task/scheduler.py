"""
Task scheduler for BoarAi.

Checks scheduled tasks periodically and executes them when their
next_run_at time arrives.  Supports:
- "once":     Run at a specific datetime
- "interval": Run every N minutes/hours/days (e.g. "30m", "2h", "7d")
- "cron":     Standard 5-field cron expression (e.g. "0 9 * * 1-5")

All triggers share TaskManager's execution and commit path.
"""

import asyncio
import logging
from dataclasses import replace
from typing import Optional

from .manager import get_task_manager
from .status import TaskStatus
from .timeutil import now_for_schedule
from .schedule_expr import initialize_schedule, interval_delta, next_cron
from boarai.core.runtime import spawn

logger = logging.getLogger(__name__)

CHECK_INTERVAL = 10  # seconds


class TaskScheduler:
    """Background scheduler for cron, interval, and once tasks."""

    def __init__(self) -> None:
        self._task_obj: Optional[asyncio.Task] = None
        self._running = False
        self._closing = False
        self._handles: dict[str, asyncio.Task] = {}

    async def start(self) -> None:
        if self._running:
            return
        self._closing = False
        self._running = True
        self._task_obj = asyncio.create_task(self._run_loop())
        logger.info(f"Task scheduler started (check every {CHECK_INTERVAL}s)")

    async def stop(self) -> None:
        self._closing = True
        self._running = False
        if self._task_obj and not self._task_obj.done():
            self._task_obj.cancel()
            try:
                await self._task_obj
            except asyncio.CancelledError:
                pass
        manager = get_task_manager()
        for tid, handle in tuple(self._handles.items()):
            if not handle.done():
                await manager.pause_task(tid)
        if self._handles:
            await asyncio.gather(*tuple(self._handles.values()), return_exceptions=True)
        logger.info("Task scheduler stopped")

    def _launch(self, task_manager, task) -> None:
        tid = task.task_id
        schedule = task.schedule

        async def run_due():
            if not self._closing and task.status == TaskStatus.PENDING and task.schedule is schedule:
                await task_manager.execute_task(tid, wait=True, trigger="schedule")

        handle = spawn(run_due())
        if handle is not None:
            self._handles[tid] = handle
            handle.add_done_callback(lambda done: self._handles.pop(tid, None)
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

        for task in tasks:
            if (not task.schedule or task.task_id in task_manager._running_handles
                    or task.task_id in self._handles):
                continue
            try:
                sched = task.schedule
                if not sched.next_run_at or sched.next_run_at.tzinfo is not None:
                    # Legacy records may not have had a first deadline persisted.
                    initialize_schedule(sched, task.created_at)
                    await task_manager._save(task)
                if now_for_schedule(sched.timezone) >= sched.next_run_at:
                    self._launch(task_manager, task)
            except (ValueError, TypeError, OverflowError, OSError) as exc:
                logger.warning("Cannot schedule task %s: %s", task.task_id, exc)


def schedule_after_run(schedule, success: bool):
    """Return (new schedule, rearm) without mutating the last durable snapshot."""
    if not schedule or schedule.type == "once":
        return schedule, False
    sched = replace(schedule)
    now = now_for_schedule(sched.timezone)
    base = sched.next_run_at
    # An early manual run leaves the next scheduled slot intact.
    if base is None or base <= now:
        delta = interval_delta(sched.expression) if sched.type == "interval" else None
        if delta and base:
            sched.next_run_at = base + delta * ((now - base) // delta + 1)
        elif delta:
            sched.next_run_at = now + delta
        else:
            sched.next_run_at = next_cron(sched.expression, now)
    sched.consecutive_failures = 0 if success else sched.consecutive_failures + 1
    limit = sched.max_consecutive_failures
    rearm = success or (sched.reschedule_on_failure and
                        (not limit or sched.consecutive_failures < limit))
    return sched, rearm


# Global singleton
_scheduler: Optional[TaskScheduler] = None


def get_task_scheduler() -> TaskScheduler:
    global _scheduler
    if _scheduler is None:
        _scheduler = TaskScheduler()
    return _scheduler
