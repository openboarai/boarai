"""
Task manager for BoarAi task system.

TaskManager is the central orchestrator for all task operations.
It manages:
- Task CRUD (create, read, update, delete)
- Executor registration (extensible task types)
- Task execution lifecycle (single worker per task, waitable, retry-capable)
- Sub-task tree with auto-pause/resume of parent
- Run history recording
- Startup recovery of orphaned tasks
- Publishing task events via EventBus
"""

import asyncio
import logging
import uuid
from dataclasses import replace
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

from .kind import TaskKind
from .status import TaskStatus
from .models import Task, TaskStep, TaskResult, TaskSchedule, TaskRunRecord
from .storage import TaskPersistenceError, TaskStorage
from .schedule_expr import initialize_schedule
from .scripts import ScriptLibrary, is_trial, validate_arguments
from .run_files import cleanup_runs, retire_record
from .executor import (
    BaseTaskExecutor,
    ExecContext,
    ScriptExecutor,
    AIExecutor,
)
from . import events as task_events
from boarai.core.event import EventBus, get_event_bus
from boarai.core.runtime import spawn

logger = logging.getLogger(__name__)

MAX_RUN_HISTORY = 50  # keep latest N runs

# Max exponential-backoff delay for task retry (seconds)
_MAX_RETRY_BACKOFF = 60.0


class TaskManager:
    """Central task orchestrator."""

    def __init__(
        self,
        storage_path: Optional[Path] = None,
        event_bus: Optional[EventBus] = None,
        llm_service: Any = None,
        session_manager: Any = None,
        run_manager: Any = None,
    ):
        self._event_bus = event_bus or get_event_bus()
        self._storage = TaskStorage(storage_path) if storage_path else None
        self._llm = llm_service
        self._session_manager = session_manager
        self._run_manager = run_manager

        # In-memory task cache
        self._tasks: Dict[str, Task] = {}
        self._lock = asyncio.Lock()

        # Running execution handles (task_id -> asyncio.Task)
        self._running_handles: Dict[str, asyncio.Task] = {}

        self._stopping = False
        self._finishing: set[str] = set()
        self._deleting: set[str] = set()
        self._child_events: Dict[str, asyncio.Event] = {}

        # Cancel / pause intent (memory-only — cleared on execution disposition)
        self._cancel_intent: set[str] = set()
        self._pause_intent: set[str] = set()

        # Reverse dependency index: dep_id -> set of waiter task_ids.
        # Built lazily on demand and maintained by create/update/delete.
        self._dep_waiters: Dict[str, set] = {}

        # Registered executors
        self._executors: Dict[TaskKind, BaseTaskExecutor] = {}
        self._register_core_executors()
        self.scripts = ScriptLibrary(self)
        from .notifications import TaskNotifications
        self.notifications = TaskNotifications(self)

    @property
    def storage_path(self) -> Path:
        if self._storage is None:
            raise ValueError("Script storage is not configured")
        return self._storage._storage_path

    # --- Late binding (P1-7 workaround) ---

    def bind_if_missing(
        self,
        *,
        storage_path: Optional[Path] = None,
        session_manager: Any = None,
        run_manager: Any = None,
        llm_service: Any = None,
    ) -> None:
        """Fill optional dependencies if they are currently None. Idempotent."""
        if self._storage is None and storage_path is not None:
            self._storage = TaskStorage(storage_path)
        if self._session_manager is None and session_manager is not None:
            self._session_manager = session_manager
        if self._run_manager is None and run_manager is not None:
            self._run_manager = run_manager
        if self._llm is None and llm_service is not None:
            self._llm = llm_service

    # --- Executor registry ---

    def _register_core_executors(self) -> None:
        self._executors[TaskKind.SCRIPT] = ScriptExecutor()
        self._executors[TaskKind.AI] = AIExecutor()
        logger.info("Registered core executors: script, ai")

    def register_executor(self, kind: TaskKind, executor: BaseTaskExecutor) -> None:
        if kind in self._executors:
            raise ValueError(f"Executor for kind '{kind}' is already registered")
        self._executors[kind] = executor
        logger.info(f"Registered executor for kind: {kind}")

    def get_executor(self, kind: TaskKind) -> Optional[BaseTaskExecutor]:
        return self._executors.get(kind)

    def list_executor_kinds(self) -> List[str]:
        return [k.value for k in self._executors]

    # --- Task CRUD ---

    @staticmethod
    def _validate_script(path, args, env):
        if path is not None and (not isinstance(path, str) or "\0" in path):
            raise ValueError("Invalid script path")
        validate_arguments(args, env)

    async def create_task(
        self,
        title: str,
        description: str = "",
        kind: TaskKind = TaskKind.AI,
        script_path: Optional[str] = None,
        script_args: Optional[List[str]] = None,
        script_env: Optional[Dict[str, str]] = None,
        prompt: Optional[str] = None,
        model: Optional[str] = None,
        steps: Optional[List[TaskStep]] = None,
        session_id: str = "",
        session_mode: str = "once",
        parent_task_id: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
        schedule: Optional[TaskSchedule] = None,
        max_retries: int = 0,
        timeout_seconds: int = 0,
        depends_on: Optional[List[str]] = None,
        agent_id: Optional[str] = None,
        script_revision: Optional[str] = None,
        notification: Optional[dict] = None,
        _trial: bool = False,
    ) -> Task:
        from ..notification import validate
        notification = await validate(notification)
        kind = TaskKind(kind)
        self._validate_script(script_path, script_args, script_env)
        if is_trial(script_path) and not _trial:
            raise ValueError("Trial sources are private to their original task")
        if not 0 <= max_retries <= 10 or timeout_seconds < 0:
            raise ValueError("max_retries must be 0-10 and timeout_seconds nonnegative")
        if session_mode not in ("once", "always", "manual"):
            raise ValueError("Unknown session mode")
        if parent_task_id and schedule:
            raise ValueError("Subtasks follow the parent schedule")
        created = datetime.now()
        if schedule:
            schedule = replace(schedule)
            initialize_schedule(schedule, created)
        deps = self._dependency_ids(depends_on)
        task_id = Task.generate_id()
        task = Task(
            task_id=task_id, title=title, description=description, kind=kind,
            script_path=script_path, script_args=script_args, script_env=script_env,
            prompt=prompt, model=model, agent_id=agent_id, session_id=session_id or "",
            session_mode=session_mode, parent_task_id=parent_task_id or None, root_task_id=task_id,
            steps=TaskStep.for_creation(steps), schedule=schedule, max_retries=max_retries,
            timeout_seconds=timeout_seconds, depends_on=deps, metadata=metadata or {},
            created_at=created, updated_at=created, notification=notification,
        )
        parent = await self.get_task(parent_task_id) if parent_task_id else None
        if parent_task_id and not parent:
            raise ValueError(f"Parent task not found: {parent_task_id}")
        if parent:
            task.root_task_id = parent.root_task_id or parent.task_id

        if session_mode == "once" and not task.session_id and self._session_manager:
            session = await self._session_manager.create_session()
            if session:
                task.session_id = getattr(session, "session_id", None) or getattr(session, "id", "")
                if title and getattr(session, "is_default_title", False):
                    session.title = session.generate_title(title) or title
                await self._session_manager.save_session(task.session_id)

        async with self._lock:
            if script_revision is not None:
                try:
                    current = await self.scripts.read(script_path)
                except FileNotFoundError as exc:
                    raise ValueError("Script was deleted. Reload before creating the task") from exc
                if current["revision"] != script_revision:
                    raise ValueError("Script changed. Reload before creating the task")
            if parent:
                if self._tasks.get(parent_task_id) is not parent or parent.status.is_terminal:
                    raise ValueError("Cannot attach a child to a missing or finished task")
                self._validate_edges(parent_task_id, deps)
            await self._save(task)
            if parent:
                parent_active = (parent.task_id in self._running_handles
                                 and parent.task_id not in self._finishing)
                previous = parent.status
                linked = replace(parent, sub_task_ids=[*parent.sub_task_ids, task_id],
                                 sub_tasks=[*parent.sub_tasks, task], updated_at=datetime.now())
                if parent_active:
                    linked.status = TaskStatus.PAUSED
                try:
                    await self._commit(parent, linked)
                except (OSError, asyncio.CancelledError):
                    if self._storage:
                        await self._storage.delete_task(task_id)
                    raise
            self._tasks[task_id] = task
            self._index_deps(task)

        if parent:
            await task_events.publish_task_sub_created(parent_task_id, task_id, title, kind.value)
            if parent_active:
                await self._notify(linked, previous)
        await task_events.publish_task_created(task)
        if task.session_id:
            await self._sync_taskstate(task, completed=False)
        if parent and parent_active and parent_task_id in self._running_handles:
            await self.execute_task(task_id, trigger="subtask")
        return task

    async def get_task(self, task_id: str, include_tree: bool = False) -> Optional[Task]:
        task = self._tasks.get(task_id)
        if task:
            if include_tree:
                await self._ensure_sub_tasks_loaded(task)
            return task
        task = await self._resolve_task(task_id)
        if task:
            task = self._tasks.setdefault(task_id, task)
            self._index_deps(task)
            if include_tree:
                await self._ensure_sub_tasks_loaded(task)
        return task

    @staticmethod
    def _dependency_ids(value) -> list[str]:
        if value is None:
            return []
        if not isinstance(value, list) or any(not isinstance(v, str) or not v.strip() for v in value):
            raise ValueError("depends_on must be a list of task IDs")
        return list(dict.fromkeys(value))

    def _validate_edges(self, task_id: str, deps: list[str]) -> None:
        pending = list(deps)
        seen = set()
        while pending:
            tid = pending.pop()
            if tid == task_id:
                raise ValueError("Circular task dependency")
            if tid in seen:
                continue
            seen.add(tid)
            task = self._tasks.get(tid)
            if task:
                pending.extend(task.depends_on)
                pending.extend(task.sub_task_ids)

    async def _commit(self, task: Task, snapshot: Task) -> None:
        """Caller holds _lock. Only expose the new fields after durable save."""
        await self._save(snapshot)
        task.__dict__.update(vars(snapshot))

    async def _notify(self, task: Task, old_status: TaskStatus) -> None:
        await task_events.publish_task_updated(task)
        if old_status == task.status:
            return
        await task_events.publish_task_status_changed(task, old_status.value)
        if task.status == TaskStatus.COMPLETED:
            await task_events.publish_task_completed(task)
        elif task.status == TaskStatus.FAILED:
            await task_events.publish_task_failed(task)
        elif task.status == TaskStatus.CANCELLED:
            await task_events.publish_task_cancelled(task)
        if task.status.is_terminal:
            if task.session_id:
                await self._sync_taskstate(task, completed=True)
            self._signal_parent(task)

    async def edit_task(self, task_id: str, **fields: Any) -> Optional[Task]:
        """External status changes must control the actual execution."""
        task = await self.get_task(task_id)
        if not task:
            return None
        status = fields.get("status")
        if status in (TaskStatus.RUNNING, TaskStatus.QUEUED):
            raise ValueError("Use execute to start a task")
        if status in (TaskStatus.CANCELLED, TaskStatus.PAUSED):
            if len(fields) != 1:
                raise ValueError("Cancel or pause separately from other edits")
            if status == TaskStatus.CANCELLED:
                await self.cancel_task(task_id)
            elif not await self.pause_task(task_id):
                raise ValueError("Task cannot be paused in its current state")
            return task
        if status == TaskStatus.PENDING and task.status.is_terminal:
            fields.update(retry_count=0, progress=0.0, result=None, error=None,
                          started_at=None, completed_at=None)
        updated = await self.update_task(task_id, _external=True, **fields)
        if updated and status == TaskStatus.COMPLETED:
            await self._wake_dependents(updated)
        return updated

    async def update_task(self, task_id: str, *, _external=False, **fields: Any) -> Optional[Task]:
        if "notification" in fields:
            from ..notification import validate
            fields["notification"] = await validate(fields["notification"])
        for name in ("max_retries", "timeout_seconds", "retry_count"):
            if fields.get(name) is not None and fields[name] < 0:
                raise ValueError("Task counters and timeout must be nonnegative")
        if (fields.get("max_retries") or 0) > 10:
            raise ValueError("max_retries must be 0-10")
        task = await self.get_task(task_id)
        if not task:
            return None
        async with self._lock:
            if self._tasks.get(task_id) is not task:
                return None
            old = task.status
            if fields.get("status") is None:
                fields.pop("status", None)
            else:
                fields["status"] = TaskStatus(fields["status"])
            if _external and task_id in self._running_handles and any(
                key in fields for key in ("status", "result", "kind", "schedule", "session_id",
                                          "session_mode", "depends_on", "retry_count",
                                          "script_path", "script_env", "script_args")
            ):
                raise ValueError("Cannot change execution settings while a task is active")
            if fields.get("status") == TaskStatus.PENDING and old == TaskStatus.RUNNING:
                raise ValueError("Cannot re-enable a running task")
            if old.is_terminal and fields.get("status", old) == old:
                fields.pop("progress", None)
                fields.pop("result", None)
            if "depends_on" in fields:
                fields["depends_on"] = self._dependency_ids(fields["depends_on"])
                self._validate_edges(task_id, fields["depends_on"])
            if fields.get("kind") is not None:
                fields["kind"] = TaskKind(fields["kind"])
            if fields.get("result") is not None:
                fields["result"] = TaskResult.from_any(fields["result"])
            if fields.get("schedule") is not None:
                schedule = replace(fields["schedule"])
                previous = task.schedule
                if previous and (previous.type, previous.expression, previous.timezone) == (
                        schedule.type, schedule.expression, schedule.timezone):
                    schedule.consecutive_failures = previous.consecutive_failures
                    if schedule.type != "once" and schedule.next_run_at is None:
                        schedule.next_run_at = previous.next_run_at
                initialize_schedule(schedule, datetime.now())
                fields["schedule"] = schedule
            if {"script_path", "script_args", "script_env"} & fields.keys():
                self._validate_script(fields.get("script_path"), fields.get("script_args"), fields.get("script_env"))
            if _external and fields.get("script_path", task.script_path) != task.script_path and (
                    is_trial(task.script_path) or is_trial(fields.get("script_path"))):
                raise ValueError("Cannot reassign a trial source")
            nullable = {"notification", "schedule", "error", "result", "prompt", "agent_id", "model", "script_path",
                        "session_id", "session_mode", "started_at", "completed_at"}
            changes = {k: v for k, v in fields.items() if v is not None or k in nullable}
            snapshot = replace(task, **changes, updated_at=datetime.now())
            if snapshot.status != old:
                if snapshot.status == TaskStatus.RUNNING:
                    snapshot.started_at = snapshot.updated_at
                    snapshot.completed_at = None
                elif snapshot.status.is_terminal:
                    snapshot.completed_at = snapshot.updated_at
                elif snapshot.status == TaskStatus.PENDING and old.is_terminal and snapshot.schedule:
                    snapshot.schedule = replace(snapshot.schedule, consecutive_failures=0)
            previous_deps = task.depends_on
            await self._commit(task, snapshot)
            if "depends_on" in fields:
                self._unindex_deps(task, previous_deps)
                self._index_deps(task)
        await self._notify(snapshot, old)
        return task

    async def delete_task(self, task_id: str) -> bool:
        task = await self.get_task(task_id, include_tree=True)
        if not task:
            return False
        self._deleting.add(task_id)
        try:
            if task.status.is_active or task_id in self._running_handles:
                await self.cancel_task(task_id)
            for sub in list(task.sub_tasks):
                await self.delete_task(sub.task_id)
            async with self._lock:
                if self._storage and not await self._storage.delete_task(task_id):
                    raise OSError(f"Cannot delete task {task_id}")
                self._tasks.pop(task_id, None)
                self._unindex_deps(task)
                parent = self._tasks.get(task.parent_task_id)
                if parent and parent.task_id not in self._deleting:
                    await self._commit(parent, replace(
                        parent, sub_task_ids=[i for i in parent.sub_task_ids if i != task_id],
                        sub_tasks=[c for c in parent.sub_tasks if c.task_id != task_id],
                        updated_at=datetime.now(),
                    ))
            if self._storage:
                try:
                    await cleanup_runs(self.storage_path, task)
                except (OSError, ValueError) as exc:
                    logger.warning("Could not remove task archives: %s", exc)
            self._signal_parent(task)
            return True
        finally:
            self._deleting.discard(task_id)

    async def list_tasks(
        self,
        session_id: Optional[str] = None,
        status: Optional[TaskStatus] = None,
        kind: Optional[TaskKind] = None,
        parent_task_id: Optional[str] = None,
        limit: Optional[int] = 100,
        offset: int = 0,
        include_subtasks: bool = False,
    ) -> List[Task]:
        # Merge memory + storage IDs; batch-load the disk-only ones
        mem_ids = set(self._tasks.keys())
        sto_ids = set(await self._storage.list_tasks()) if self._storage else set()
        disk_only = sorted(sto_ids - mem_ids)
        if disk_only and self._storage:
            loaded = await self._storage.load_many(disk_only)
            for t in loaded:
                self._index_deps(self._tasks.setdefault(t.task_id, t))
        all_ids = mem_ids | sto_ids

        results = []
        for tid in all_ids:
            t = self._tasks.get(tid) or await self._resolve_task(tid)
            if not t:
                continue
            if session_id and t.session_id != session_id:
                continue
            if status and t.status != status:
                continue
            if kind and t.kind != kind:
                continue
            if parent_task_id is not None:
                if t.parent_task_id != parent_task_id:
                    continue
            elif not include_subtasks and t.parent_task_id is not None:
                # Default: only root tasks
                continue
            results.append(t)

        results.sort(key=lambda t: t.created_at, reverse=True)
        return results[offset:offset + limit] if limit is not None else results[offset:]

    # --- Sub-task management ---

    async def create_sub_task(
        self,
        parent_task_id: str,
        title: str,
        description: str = "",
        kind: TaskKind = TaskKind.AI,
        script_path: Optional[str] = None,
        script_args: Optional[List[str]] = None,
        prompt: Optional[str] = None,
        steps: Optional[List[TaskStep]] = None,
    ) -> Task:
        parent = await self.get_task(parent_task_id)
        if not parent:
            raise ValueError(f"Parent task not found: {parent_task_id}")

        sub_task = await self.create_task(
            title=title,
            description=description,
            kind=kind,
            script_path=script_path,
            script_args=script_args,
            prompt=prompt,
            steps=steps,
            session_id=parent.session_id,
            parent_task_id=parent_task_id,
        )

        return sub_task

    async def get_sub_tasks(
        self, parent_task_id: str, recursive: bool = False
    ) -> List[Task]:
        parent = await self.get_task(parent_task_id, include_tree=True)
        if not parent:
            return []
        if not recursive:
            return list(parent.sub_tasks)

        result = []

        async def _collect(t: Task):
            for sub in t.sub_tasks:
                result.append(sub)
                await _collect(sub)

        await _collect(parent)
        return result

    async def get_task_tree(self, task_id: str) -> Optional[Task]:
        return await self.get_task(task_id, include_tree=True)

    # --- Execution ---

    async def submit_task(self, task_id: str, *, restart: bool = False) -> Task:
        """Report a refused manual submission instead of claiming the task started."""
        task = await self.execute_task(task_id, restart=restart)
        if task_id not in self._running_handles:
            raise RuntimeError("No worker accepted this task. Check its status and try again.")
        return task

    async def execute_task(self, task_id: str, *, wait: bool = False, restart: bool = False,
                           trigger: str = "manual") -> Task:
        """Join the current worker, or claim a new one before yielding control."""
        task = await self.get_task(task_id)
        if task is None or task_id in self._deleting:
            raise ValueError(f"Task not found: {task_id}")
        if self._stopping or self._interrupted(task_id):
            return task
        handle = self._running_handles.get(task_id)
        if handle is None or handle.done():
            if trigger != "manual" and task.status != TaskStatus.PENDING:
                return task
            if task.status.is_terminal and not restart:
                return task
            handle = spawn(self._run_task(task, restart, trigger))
            self._running_handles[task_id] = handle
            handle.add_done_callback(lambda done: self._release(task_id, done))
        if wait and handle is not asyncio.current_task():
            try:
                await asyncio.shield(handle)
            except asyncio.CancelledError:
                if not handle.cancelled():
                    raise
        return task

    def _release(self, tid, handle):
        if self._running_handles.get(tid) is handle:
            self._running_handles.pop(tid, None)

    def _interrupted(self, tid):
        return tid in self._cancel_intent or tid in self._pause_intent

    async def _run_task(self, task, restart, trigger):
        tid = task.task_id
        try:
            if self._stopping or self._interrupted(tid):
                return
            if restart and task.status.is_terminal:
                await self.update_task(tid, status=TaskStatus.PENDING, retry_count=0,
                                       progress=0.0, result=None, error=None,
                                       started_at=None, completed_at=None)
            if task.status not in (TaskStatus.PENDING, TaskStatus.PAUSED, TaskStatus.QUEUED):
                return
            if not await self._deps_all_completed(task):
                logger.info("Task %s is waiting on dependencies", tid)
                return
            await self._execute_attempts(task, trigger)
            if self._stopping and task.status.is_active and not self._interrupted(tid):
                await self._interrupt_record(task, "pause")
        except asyncio.CancelledError:
            # Control operations commit the requested disposition after joining us.
            if not self._interrupted(tid) and not task.status.is_terminal:
                await self._interrupt_record(task, "pause")
        except Exception as exc:  # noqa: BLE001 — never abandon an active task as runnable
            logger.exception("Task %s interrupted: %s", tid, exc)
            if task.status.is_active or task.parent_task_id:
                await self._park_after_error(task, exc)
            raise
        finally:
            self._finishing.discard(tid)
            self._release(tid, asyncio.current_task())
            if task.status == TaskStatus.PAUSED:
                self._signal_parent(task)

    async def _park_after_error(self, task, exc):
        # A failed write is not an executor failure. Keep uncertain work out
        # of the dispatch queue. A durable RUNNING record also pauses on boot.
        task.status = TaskStatus.PAUSED
        task.error = f"Interrupted, verify result before resuming: {exc}"
        await task_events.publish_task_updated(task)

    def _signal_parent(self, child):
        parents = {child.parent_task_id}
        for tid in self._get_waiters(child.task_id):
            waiter = self._tasks.get(tid)
            if waiter:
                parents.add(waiter.parent_task_id)
        for tid in parents:
            changed = self._child_events.get(tid)
            if changed:
                changed.set()

    async def _wait_for_children(self, task):
        """Join every level. Dynamic children also gate the final result."""
        if not task.sub_task_ids:
            return None
        tid = task.task_id
        changed = self._child_events.setdefault(tid, asyncio.Event())
        try:
            while True:
                changed.clear()
                await self._ensure_sub_tasks_loaded(task)
                if len(task.sub_tasks) != len(task.sub_task_ids):
                    return "Missing subtask"
                pending = [sub for sub in task.sub_tasks if not sub.status.is_terminal]
                if not pending:
                    failures = [sub.task_id for sub in task.sub_tasks if sub.status != TaskStatus.COMPLETED]
                    return f"Unsuccessful subtasks: {', '.join(failures)}" if failures else None
                for sub in pending:
                    if sub.status == TaskStatus.PAUSED and sub.task_id not in self._running_handles:
                        return f"Subtask requires review before continuing: {sub.task_id}"
                if task.status != TaskStatus.PAUSED:
                    await self.update_task(tid, status=TaskStatus.PAUSED)
                for sub in pending:
                    if sub.status != TaskStatus.PENDING:
                        continue
                    blocked = False
                    for dep_id in sub.depends_on:
                        dep = await self.get_task(dep_id)
                        if dep is None or (dep.status.is_terminal and dep.status != TaskStatus.COMPLETED):
                            await self.update_task(sub.task_id, status=TaskStatus.SKIPPED,
                                                   error=f"Unavailable dependency: {dep_id}")
                            blocked = True
                            break
                    if not blocked:
                        await self.execute_task(sub.task_id, trigger="subtask")
                await changed.wait()
        finally:
            self._child_events.pop(tid, None)

    async def _execute_attempts(self, task: Task, trigger: str) -> None:
        tid = task.task_id
        while not self._stopping and not self._interrupted(tid):
            child_error = await self._wait_for_children(task)
            if child_error:
                await self._finish(task, TaskResult(False, error=child_error), trigger)
                return
            if not await self._deps_all_completed(task):
                return
            executor = self._executors[task.kind]
            # Never call an executor unless RUNNING is on disk. Clear the prior
            # result so a stale completion mark cannot certify this attempt.
            steps = task.steps
            if task.run_history:
                steps = [TaskStep(step.step_id, step.title, step.description) for step in steps]
            await self.update_task(tid, status=TaskStatus.RUNNING, result=None, error=None,
                                   steps=steps, progress=0.0, active_run_id=str(uuid.uuid4()))
            if self._stopping or self._interrupted(tid):
                return
            validation_error = await executor.validate(task)
            if self._stopping or self._interrupted(tid):
                return
            if validation_error:
                await self._finish(task, TaskResult(False, error=validation_error), trigger)
                return

            async def on_progress(value: float):
                await self.update_task(tid, progress=min(1.0, max(0.0, value)))

            try:
                context = ExecContext(
                    event_bus=self._event_bus, llm_service=self._llm,
                    session_manager=self._session_manager, run_manager=self._run_manager,
                    task_manager=self, storage_path=getattr(self._storage, "_storage_path", None),
                    output_dir=str(self._storage._get_output_dir(tid)) if self._storage else None,
                )
                result = await executor.execute(task, context, progress_callback=on_progress)
            except TaskPersistenceError:
                raise
            except Exception as exc:  # noqa: BLE001 — normalize executor exceptions into attempt failures
                logger.exception("Task %s executor error", tid)
                result = TaskResult(success=False, error=str(exc), exit_code=-1)

            if self._interrupted(tid):
                return
            if self._stopping and (not result.success or task.sub_task_ids):
                return
            child_error = await self._wait_for_children(task)
            if child_error:
                result = TaskResult(False, error=child_error)
            if result.success or child_error or task.retry_count >= task.max_retries:
                await self._finish(task, result, trigger)
                return

            await self._record_transition(task, TaskStatus.QUEUED, result, "retry")
            await asyncio.sleep(min(2 ** task.retry_count, _MAX_RETRY_BACKOFF))
            if task.status != TaskStatus.QUEUED:
                return
            trigger = "retry"

    # --- Reverse dependency index (III-2) ---

    def _index_dep(self, dep_id: str, waiter_id: str) -> None:
        """Register waiter_id as waiting on dep_id."""
        self._dep_waiters.setdefault(dep_id, set()).add(waiter_id)

    def _index_deps(self, task: Task) -> None:
        """Register a task's depends_on edges into the reverse index."""
        if not task.depends_on:
            return
        for dep_id in task.depends_on:
            self._index_dep(dep_id, task.task_id)

    def _unindex_deps(self, task: Task, deps=None) -> None:
        for dep_id in task.depends_on if deps is None else deps:
            waiters = self._dep_waiters.get(dep_id)
            if waiters:
                waiters.discard(task.task_id)
                if not waiters:
                    self._dep_waiters.pop(dep_id, None)

    def _get_waiters(self, task_id: str) -> List[str]:
        """Return task IDs waiting on the given task (via reverse index)."""
        return sorted(self._dep_waiters.get(task_id, set()))

    async def _wake_dependents(self, task: Task) -> None:
        for tid in self._get_waiters(task.task_id):
            waiter = await self.get_task(tid)
            # The scheduler alone decides when a dated dependent becomes due.
            if not waiter or waiter.status != TaskStatus.PENDING or waiter.schedule:
                continue
            if waiter.parent_task_id and waiter.parent_task_id not in self._running_handles:
                continue
            if await self._deps_all_completed(waiter):
                await self.execute_task(tid, trigger="dependency")

    async def _deps_all_completed(self, task: Task) -> bool:
        for dep_id in task.depends_on:
            dep = await self.get_task(dep_id)
            if not dep:
                return False
            if dep.status == TaskStatus.COMPLETED:
                continue
            # A successful recurring task is already pending its next cycle.
            if (dep.status == TaskStatus.PENDING and dep.schedule and dep.run_history
                    and dep.run_history[-1].success):
                continue
            return False
        return True

    async def _finish(self, task, result, trigger):
        while True:
            status = TaskStatus.COMPLETED if result.success else TaskStatus.FAILED
            if await self._record_transition(task, status, result, trigger):
                if result.success:
                    await self._wake_dependents(task)
                return
            # A child was attached between the previous join and the commit.
            error = await self._wait_for_children(task)
            if error:
                result = TaskResult(False, error=error)

    async def _record_transition(self, task, status, result, trigger):
        """Commit one attempt, including history and the next deadline, in one write."""
        from .scheduler import schedule_after_run

        async with self._lock:
            if self._tasks.get(task.task_id) is not task:
                return True
            final = status in (TaskStatus.COMPLETED, TaskStatus.FAILED)
            if status == TaskStatus.COMPLETED and any(not c.status.is_terminal for c in task.sub_tasks):
                return False
            now = datetime.now()
            old = task.status
            run_status = status.value if status != TaskStatus.QUEUED else "failed"
            record = TaskRunRecord(
                run_id=task.active_run_id or str(uuid.uuid4()), started_at=task.started_at, completed_at=now,
                status=run_status, success=result.success, error=result.error,
                output_preview=(result.output or "")[:500] or None, exit_code=result.exit_code,
                trigger=trigger, archive_warning=result.metadata.get("archive_warning"),
            )
            if final or status == TaskStatus.CANCELLED:
                from .notifications import prepare
                prepare(task, record, result)
            history = task.run_history.copy()
            while len(history) >= MAX_RUN_HISTORY and not any(
                    d["status"] in ("pending", "sending") for d in history[0].deliveries):
                retired = history.pop(0)
                if not self._storage:
                    continue
                try:
                    await asyncio.to_thread(retire_record, self.storage_path, task.task_id, retired)
                except (OSError, ValueError) as exc:
                    logger.warning("Could not index retired run: %s", exc)
            count = trigger not in ("pause", "cancel")
            event = replace(
                task, status=status, updated_at=now, active_run_id=None,
                completed_at=now if status.is_terminal else None,
                progress=1.0 if result.success else task.progress, error=result.error,
                result=result if final else None,
                retry_count=task.retry_count + int(status == TaskStatus.QUEUED),
                run_history=[*history, record],
                success_count=task.success_count + int(count and result.success),
                failure_count=task.failure_count + int(count and not result.success),
            )
            rearm = False
            if final:
                event.schedule, rearm = schedule_after_run(task.schedule, result.success)
            snapshot = event
            if rearm:
                snapshot = replace(event, status=TaskStatus.PENDING, progress=0.0, started_at=None,
                                   completed_at=None, result=None, error=None, retry_count=0)
            await self._commit(task, snapshot)
            if final:
                self._finishing.add(task.task_id)
        self.notifications.schedule(task, record)
        await self._notify(event, old)
        if rearm:
            await self._notify(snapshot, status)
        return True

    async def _interrupt_record(self, task, action):
        paused = action == "pause"
        status = TaskStatus.PAUSED if paused else TaskStatus.CANCELLED
        reason = "Paused" if paused else "Cancelled"
        await self._record_transition(task, status, TaskResult(False, error=reason), action)

    async def _interrupt(self, task, action):
        tid = task.task_id
        intents = self._pause_intent if action == "pause" else self._cancel_intent
        async with self._lock:
            handle = self._running_handles.get(tid)
            if self._interrupted(tid) or tid in self._finishing:
                return False
            if task.status.is_terminal and not handle:
                return False
            if action == "pause" and not handle and not task.status.is_active:
                return False
            intents.add(tid)
            if handle and handle is not asyncio.current_task() and not handle.done():
                handle.cancel()
        try:
            if handle and handle is not asyncio.current_task():
                await asyncio.gather(handle, return_exceptions=True)
            try:
                await self._interrupt_record(task, action)
            except TaskPersistenceError as exc:
                await self._park_after_error(task, exc)
                raise
            return True
        finally:
            intents.discard(tid)
            self._signal_parent(task)

    async def cancel_task(self, task_id: str) -> bool:
        task = await self.get_task(task_id, include_tree=True)
        if not task:
            return False
        await self._interrupt(task, "cancel")
        for child in list(task.sub_tasks):
            await self.cancel_task(child.task_id)
        return True

    async def pause_task(self, task_id: str) -> bool:
        task = await self.get_task(task_id)
        if not task:
            return False
        return await self._interrupt(task, "pause")

    async def resume_task(self, task_id: str) -> bool:
        task = await self.get_task(task_id)
        if (not task or task.status != TaskStatus.PAUSED or self._stopping
                or task_id in self._running_handles or self._interrupted(task_id)):
            return False
        await self.update_task(task_id, status=TaskStatus.PENDING)
        if not task.schedule:
            await self.execute_task(task_id, trigger="resume")
        return True

    # --- Step management ---

    async def update_progress(self, task_id: str, progress: float) -> bool:
        task = await self.update_task(task_id, progress=min(max(progress, 0.0), 1.0))
        if task:
            await task_events.publish_task_progress(task)
            return True
        return False

    async def start_step(self, task_id: str, step_id: int) -> bool:
        return await self._set_step(task_id, step_id, TaskStatus.RUNNING)

    async def complete_step(
        self, task_id: str, step_id: int, result: Optional[str] = None
    ) -> bool:
        return await self._set_step(task_id, step_id, TaskStatus.COMPLETED, result)

    async def _set_step(self, task_id, step_id, status, result=None):
        task = await self.get_task(task_id)
        async with self._lock:
            if task is None or self._tasks.get(task_id) is not task:
                return False
            index = next((i for i, s in enumerate(task.steps) if s.step_id == step_id), None)
            if index is None:
                return False
            step = task.steps[index]
            if step.status == status:
                return True
            if task.status.is_terminal or step.status.is_terminal:
                return False
            now = datetime.now()
            steps = task.steps.copy()
            progress = task.progress
            if status == TaskStatus.COMPLETED:
                steps[index] = replace(step, status=status, result=result, completed_at=now)
                progress = sum(s.status == status for s in steps) / len(steps)
            else:
                steps[index] = replace(step, status=status, started_at=now)
            snapshot = replace(task, steps=steps, progress=progress, updated_at=now)
            await self._commit(task, snapshot)
        await task_events.publish_task_updated(snapshot)
        if status == TaskStatus.COMPLETED:
            await task_events.publish_task_progress(snapshot)
            await task_events.publish_task_step_completed(task_id, step_id, step.title or f"Step {step_id}")
        return True

    # --- Lifecycle ---

    async def start(self) -> None:
        """Start manager: load existing tasks and recover orphaned states."""
        logger.info("Task manager starting...")
        self._stopping = False
        self._dep_waiters.clear()
        if self._storage:
            for tid in await self._storage.list_tasks():
                try:
                    t = await self._storage.load_task(tid)
                    if t:
                        self._tasks[tid] = t
                except Exception:
                    pass
            logger.info(f"Loaded {len(self._tasks)} tasks from storage")

        for task in self._tasks.values():
            self._index_deps(task)
        for task in self._tasks.values():
            for record in task.run_history:
                self.notifications.schedule(task, record)
        # Recover tasks stuck in RUNNING/QUEUED
        await self._recover_orphaned_tasks()

        for task in tuple(self._tasks.values()):
            if (task.depends_on and task.status == TaskStatus.PENDING and task.is_root()
                    and not task.schedule and await self._deps_all_completed(task)):
                await self.execute_task(task.task_id, trigger="dependency")
        logger.info("Task manager started")

    @staticmethod
    def _task_output_text(task: Any) -> str:
        """The answer text a completion mark was written for."""
        result = getattr(task, "result", None)
        if result is None:
            return ""
        if isinstance(result, str):
            return result
        output = getattr(result, "output", None)
        if isinstance(output, str):
            return output
        if isinstance(result, dict):
            for key in ("output", "result", "text"):
                value = result.get(key)
                if isinstance(value, str) and value:
                    return value
        return str(result)

    @classmethod
    def _completion_state(cls, task: Any) -> str:
        """How trustworthy this task's recorded result is after a restart."""
        try:
            from boarai.core.runtime.artifact_mark import classify, fingerprint_text

            return classify(
                "task",
                task.task_id,
                output_fp=fingerprint_text(cls._task_output_text(task)),
            )
        except Exception:  # noqa: BLE001 — recovery must never crash startup
            return "missing"

    async def _recover_orphaned_tasks(self) -> None:
        """Recover running/queued tasks: complete if proven, else paused."""
        orphan_count = 0
        for tid, task in list(self._tasks.items()):
            if task.status not in (TaskStatus.RUNNING, TaskStatus.QUEUED):
                continue
            state = self._completion_state(task)
            if state == "complete" and task.result and task.result.success and not task.sub_task_ids:
                try:
                    await self._record_transition(task, TaskStatus.COMPLETED, task.result, "recovery")
                finally:
                    self._finishing.discard(tid)
                logger.info("Recovered task %s with matching completion mark", tid)
                continue
            reason = f"System restart: task was interrupted ({state})"
            if task.active_run_id:
                await self._record_transition(task, TaskStatus.PAUSED, TaskResult(False, error=reason), "pause")
            else:
                task.status = TaskStatus.PAUSED
                task.updated_at = datetime.now()
                task.error = reason
                await self._save(task)
            orphan_count += 1
            logger.warning(
                f"Recovered orphaned task {tid}: {task.title} -> PAUSED ({state})"
            )
        if orphan_count:
            logger.info(f"Recovered {orphan_count} orphaned tasks")

    def begin_shutdown(self):
        """Close admission before stopping either the scheduler or RunManager."""
        self._stopping = True

    async def stop(self) -> None:
        self.begin_shutdown()
        for tid in tuple(self._running_handles):
            task = self._tasks.get(tid)
            if task:
                try:
                    await self._interrupt(task, "pause")
                except TaskPersistenceError:
                    logger.exception("Failed to persist shutdown for task %s", tid)
        remaining = [h for h in self._running_handles.values() if h is not asyncio.current_task()]
        if remaining:
            await asyncio.gather(*remaining, return_exceptions=True)
        await self.notifications.stop()
        logger.info("Task manager stopped")

    async def _resolve_task(self, task_id: str) -> Optional[Task]:
        if self._storage:
            return await self._storage.load_task(task_id)
        return None

    async def _save(self, task: Task) -> None:
        if self._storage:
            try:
                saved = await self._storage.save_task(task)
            except OSError as exc:
                raise TaskPersistenceError(f"Failed to persist task {task.task_id}") from exc
            if not saved:
                raise TaskPersistenceError(f"Failed to persist task {task.task_id}")

    async def _ensure_sub_tasks_loaded(self, task: Task) -> None:
        children = []
        for tid in task.child_ids():
            child = await self.get_task(tid, include_tree=True)
            if child:
                children.append(child)
        task.sub_tasks = children

    async def _sync_taskstate(self, task: Task, *, completed: bool) -> None:
        from boarai.core.prompt.task_state import get_task_state_manager

        def sync():
            manager = get_task_state_manager()
            state = manager.load(task.session_id)
            if completed:
                entry = f"{task.title}: {task.status.value}"
                if entry not in state.completed:
                    state.completed.append(entry)
                if task.status == TaskStatus.FAILED and task.error:
                    state.open_questions.append(f"Task failed: {task.error}")
            else:
                entry = f"[Task] {task.title}"
                if task.title and entry not in state.working_files:
                    state.working_files.append(entry)
                state.goal = state.goal or task.title
                state.current_step = state.current_step or f"Task created: {task.title}"
            manager.save(task.session_id, state)

        try:
            async with self._lock:
                await asyncio.to_thread(sync)
        except Exception:  # noqa: BLE001 — prompt state must not invalidate a durable task
            logger.warning("Could not sync task state for %s", task.task_id, exc_info=True)

    async def cleanup_old_tasks(self, retention_days: int = 7) -> int:
        cutoff = datetime.now() - timedelta(days=retention_days)
        deleted = 0
        ids = set(self._tasks.keys())
        if self._storage:
            ids |= set(await self._storage.list_tasks())
        for tid in list(ids):
            task = await self.get_task(tid)
            if not task or not task.status.is_terminal:
                continue
            if task.schedule or self._get_waiters(tid) or task.parent_task_id:
                continue  # keep referenced prerequisites and clean up children with their root
            check_time = task.completed_at or task.updated_at
            if check_time and check_time > cutoff:
                continue
            if task.sub_task_ids:
                children = await self.get_sub_tasks(tid, recursive=True)
                if any(self._get_waiters(c.task_id) or not c.status.is_terminal for c in children):
                    continue
            if await self.delete_task(tid):
                deleted += 1
        if deleted:
            logger.info(f"Cleaned up {deleted} old tasks (>{retention_days}d)")
        return deleted

    def get_stats(self) -> Dict[str, Any]:
        sc: Dict[str, int] = {}
        for s in TaskStatus:
            n = sum(1 for t in self._tasks.values() if t.status == s)
            if n:
                sc[s.value] = n
        kc: Dict[str, int] = {}
        for k in TaskKind:
            n = sum(1 for t in self._tasks.values() if t.kind == k)
            if n:
                kc[k.value] = n
        return {
            "total_tasks": len(self._tasks),
            "running_tasks": len(self._running_handles),
            "by_status": sc,
            "by_kind": kc,
            "executor_kinds": self.list_executor_kinds(),
        }


# --- Global singleton ---

_task_manager: Optional[TaskManager] = None


def get_task_manager(
    project_root: Optional[Path] = None,
    llm_service: Any = None,
    session_manager: Any = None,
    run_manager: Any = None,
) -> TaskManager:
    global _task_manager
    from boarai.core.runtime import resolve_data_dir
    data_dir = resolve_data_dir(project_root)
    if _task_manager is None:
        storage_path = data_dir / "tasks"
        _task_manager = TaskManager(
            storage_path=storage_path,
            llm_service=llm_service,
            session_manager=session_manager,
            run_manager=run_manager,
        )
    else:
        # Late-binding for deps set after initial construction
        _task_manager.bind_if_missing(
            storage_path=data_dir / "tasks",
            session_manager=session_manager,
            run_manager=run_manager,
            llm_service=llm_service,
        )
    return _task_manager
