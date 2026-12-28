"""
Task management tools — individual tools for each operation.

LLM-facing tools are task_manager and the separately guarded script_task_create;
the per-op tools below stay registered for API/WebUI/internal callers
(llm_visible=False → zero prompt cost).
"""

import logging
from typing import Dict

from boarai.core.extension.tool import (
    CompressStrategy,
    SecurityProfile,
    SuggestedCategory,
    ToolParameter,
    tool,
)

from boarai.core.task.status import TaskStatus

logger = logging.getLogger(__name__)


def _get_tm(ctx):
    try:
        return ctx.task_manager
    except Exception:
        return None


_SCHEDULE_FIELDS = {
    "type": {"type": "string", "enum": ["once", "interval", "cron"]},
    "expression": {"type": "string", "description": "interval: 30m, 4h or 1d. cron: five fields, e.g. 15 9 * * 1-5."},
    "next_run_at": {"type": "string", "description": "For once: ISO local time in timezone, e.g. 2030-01-02T09:15:00."},
    "timezone": {"type": "string", "description": "IANA time zone, e.g. Asia/Shanghai for Beijing time."},
    "run_immediately": {"type": "boolean", "description": "First recurring run due now, default false."},
    "reschedule_on_failure": {"type": "boolean", "description": "Keep recurring after a failed run, default true."},
    "max_consecutive_failures": {"type": "integer", "minimum": 0, "description": "0 means no limit."},
}
_SCHEDULE = ToolParameter(
    name="schedule", type="object", required=False,
    description="Required for timed or recurring tasks. Use once + next_run_at, or interval/cron + expression. Omit for manual.",
    schema={"properties": _SCHEDULE_FIELDS, "required": ["type"], "additionalProperties": False},
)
_NOTICE = ToolParameter(
    name="notification", type="object", required=False,
    description="Only on explicit request. Copy exact targets from notification_targets. For this chat use current=true result. Never guess. Set enabled=false to disable.",
    schema={"properties": {
        "enabled": {"type": "boolean"},
        "content_mode": {"type": "string", "enum": ["status", "summary", "full"]},
        "events": {"type": "array", "items": {"type": "string", "enum": ["completed", "failed", "cancelled"]}},
        "targets": {"type": "array", "items": {"type": "object",
                    "properties": {name: {"type": "string"} for name in ("source_id", "target_id", "binding")},
                    "required": ["source_id", "target_id", "binding"]}},
    }},
)
_EXECUTION = [
    _NOTICE,
    _SCHEDULE,
    ToolParameter(name="timeout_seconds", type="integer", required=False, description="Execution timeout, 0 for default",
                  schema={"minimum": 0}),
    ToolParameter(name="max_retries", type="integer", required=False, description="Retries per failed run",
                  schema={"minimum": 0, "maximum": 10}),
    ToolParameter(name="execute_now", type="boolean", required=False,
                  description="Start once now only if requested. Defaults to false. Do not combine with a once schedule."),
]
_STEPS = ToolParameter(
    name="steps", type="array", required=False, description="Optional steps for an AI task",
    schema={"items": {"type": "object", "required": ["title"], "properties": {
        "title": {"type": "string"}, "description": {"type": "string"},
    }}},
)
_SCRIPT_ARGS = ToolParameter(
    name="script_args", type="array", required=False, schema={"items": {"type": "string"}},
    description="Exact argv entries without Python or filename. Preserve spaces within each string.",
)


def _only(data, names):
    unknown = sorted(data.keys() - set(names))
    if unknown:
        raise ValueError("Unsupported fields: " + ", ".join(unknown))


def _text(data, name):
    value = data.get(name)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} must be a non-empty string")
    return value.strip()


def _creation_options(data):
    """Validate before writing a file or allocating a task/session."""
    from boarai.core.task.schedule_expr import parse_schedule, validate_schedule

    title = _text(data, "title")
    description = data.get("description", "")
    if not isinstance(description, str):
        raise ValueError("description must be a string")
    for key in ("execute_now", "use_existing"):
        if key in data and not isinstance(data[key], bool):
            raise ValueError(f"{key} must be a boolean")
    for key in ("max_retries", "timeout_seconds"):
        if key in data and type(data[key]) is not int:
            raise ValueError(f"{key} must be an integer")
    retries, timeout = data.get("max_retries", 0), data.get("timeout_seconds", 0)
    if not 0 <= retries <= 10 or timeout < 0:
        raise ValueError("max_retries must be 0-10 and timeout_seconds nonnegative")

    raw = data.get("schedule")
    if raw is not None:
        if not isinstance(raw, dict):
            raise ValueError("schedule must be an object with type once, interval or cron")
        raw = dict(raw)
        # Preserve legacy task_create aliases without silently dropping a time.
        if "value" in raw and "expression" not in raw:
            raw["expression"] = raw.pop("value")
        _only(raw, _SCHEDULE_FIELDS)
        if "type" not in raw and raw.get("next_run_at"):
            raw["type"] = "once"
        if raw.get("type") not in ("once", "interval", "cron"):
            raise ValueError("schedule.type must be once, interval or cron")
        for field, spec in _SCHEDULE_FIELDS.items():
            expected = {"boolean": bool, "integer": int, "string": str}[spec["type"]]
            if field in raw and type(raw[field]) is not expected:
                raise ValueError(f"schedule.{field} must be a {spec['type']}")
        if raw["type"] == "once":
            if "expression" in raw:
                if raw.get("next_run_at") and raw["next_run_at"] != raw["expression"]:
                    raise ValueError("Conflicting once times. Provide only next_run_at")
                raw["next_run_at"] = raw.pop("expression")
            if data.get("execute_now") or raw.get("run_immediately"):
                raise ValueError("For a once schedule supply only next_run_at. Omit immediate execution.")
        if raw.get("run_immediately") and (data.get("execute_now") or raw.get("next_run_at")):
            raise ValueError("Use only one of run_immediately, execute_now or an explicit first scheduled time")
        if "timezone" in raw and not raw["timezone"].strip():
            raise ValueError("Specify an IANA timezone or omit timezone")

    schedule = parse_schedule(raw)
    if schedule:
        validate_schedule(schedule)
    return dict(title=title, description=description, schedule=schedule, notification=data.get("notification"),
                timeout_seconds=timeout, max_retries=retries)


async def _created(tm, task, execute_now):
    """Distinguish persistence and submission from successful execution."""
    result = {"task_id": task.task_id, "kind": task.kind.value, "title": task.title,
              "schedule": task.schedule.to_dict() if task.schedule else None}
    if task.notification:
        result["notification"] = task.notification
    if task.script_path:
        result["script_path"] = task.script_path
    if execute_now:
        try:
            await tm.submit_task(task.task_id)
            result["submitted"] = True
        except (ValueError, RuntimeError, OSError) as exc:
            result.update(submitted=False, error=f"Task saved but start failed: {exc}. Retry execute with task_id.")
    result.update(status=task.status.value, run_count=len(task.run_history))
    return result


_SCRIPT_PARAMS = [
    ToolParameter(name="title", type="string", description="Task title"),
    ToolParameter(name="filename", type="string", description="Relative Python file name in the script library, e.g. reports/daily.py"),
    ToolParameter(name="source", type="string", required=False,
                  description="Required for new scripts. Complete UTF-8 Python code, no Markdown fences."),
    ToolParameter(name="use_existing", type="boolean", required=False,
                  description="Only for a script already in the library. Set true and omit source to reuse it unchanged."),
    _SCRIPT_ARGS,
    ToolParameter(name="description", type="string", required=False, description="Task description"),
    *_EXECUTION,
]


@tool(name="script_task_create",
      description=(
          "Create a persistent Python script task, including timed or recurring scripts. "
          "For new scripts pass filename and source together; this tool validates and saves the file. "
          "Never overwrites. Only use on user request, code runs with service permissions. "
          "Write files in the current directory. Print PROGRESS: 50 or OUTPUT_FILE: report.csv (relative path only). "
          "Omit schedule and execute_now to save without running. Check the returned task_id and schedule."
      ),
      security_profile=SecurityProfile.NONE,
      suggested_category=SuggestedCategory.DANGEROUS,
      parameters=_SCRIPT_PARAMS)
async def script_task_create(ctx, **kwargs) -> Dict:
    from boarai.core.task.scripts import script_name, validate_arguments

    tm = _get_tm(ctx)
    if not tm:
        return {"error": "Task system is not available in this environment."}
    try:
        _only(kwargs, (p.name for p in _SCRIPT_PARAMS))
        options = _creation_options(kwargs)
        name = script_name(kwargs.get("filename"))
        options["script_args"] = kwargs.get("script_args")
        validate_arguments(options["script_args"])
        if kwargs.get("use_existing"):
            if "source" in kwargs:
                raise ValueError("Omit source when use_existing is true")
            task = await tm.scripts.create_from_existing(name=name, **options)
        else:
            _text(kwargs, "source")
            task = await tm.scripts.create_task(name=name, source=kwargs["source"], **options)
        return await _created(tm, task, kwargs.get("execute_now"))
    except FileNotFoundError:
        return {"error": "Script not found in the library. Check filename or provide source for a new script."}
    except (ValueError, TypeError, OSError, OverflowError) as exc:
        return {"error": str(exc)}


# --- Create ---

@tool(name="task_create",
      description="Create a new task. Returns the task ID and status.",
      llm_visible=False,
      parameters=[
          ToolParameter(name="title", type="string", description="Task title"),
          ToolParameter(name="description", type="string", required=False, description="Task description"),
          ToolParameter(name="kind", type="string", required=False, default="ai",
                        description="Task type: ai or script", enum=["ai", "script"]),
          _STEPS,
          ToolParameter(name="script_path", type="string", required=False, description="Script path (required for script tasks)"),
          _SCRIPT_ARGS,
          ToolParameter(name="prompt", type="string", required=False, description="AI prompt (for AI tasks)"),
          ToolParameter(name="session_id", type="string", required=False, description="Associated session ID"),
          ToolParameter(name="depends_on", type="array", required=False, description="Task dependencies",
                        schema={"items": {"type": "string"}}),
          *_EXECUTION,
      ])
async def task_create(ctx, **kwargs) -> Dict:
    tm = _get_tm(ctx)
    if not tm:
        return {"error": "Task system is not available in this environment."}

    try:
        options = _creation_options(kwargs)
        kind = kwargs.get("kind", "ai")
        if kind == "ai":
            _text({"prompt": kwargs.get("prompt") or options["description"]}, "prompt")
        elif kind == "script":
            _text(kwargs, "script_path")
        task = await tm.create_task(
            **options, kind=kind, steps=kwargs.get("steps"), script_path=kwargs.get("script_path"),
            script_args=kwargs.get("script_args"), prompt=kwargs.get("prompt"),
            session_id=kwargs.get("session_id", ""), depends_on=kwargs.get("depends_on"),
        )
        return await _created(tm, task, kwargs.get("execute_now"))
    except (ValueError, TypeError, OSError, OverflowError) as exc:
        return {"error": str(exc)}


# --- Update ---

@tool(name="task_update",
      description="Update a task's status, progress, or result.",
      llm_visible=False,
      parameters=[
          ToolParameter(name="task_id", type="string", required=True, description="Task ID"),
          ToolParameter(name="status", type="string", required=False, description="New status",
                        enum=["pending", "completed", "failed", "cancelled", "paused"]),
          ToolParameter(name="progress", type="number", required=False, description="Progress 0.0-1.0 (or 0-100 integer)"),
          ToolParameter(name="result", type="string", required=False, description="Result text"),
      ])
async def task_update(ctx, **kwargs) -> Dict:
    tm = _get_tm(ctx)
    if not tm:
        return {"error": "Task system is not available in this environment."}
    task_id = kwargs.get("task_id", "")
    task = await tm.get_task(task_id)
    if not task:
        return {"error": f"Task not found: {task_id}"}

    status = kwargs.get("status")
    if task.status.is_terminal:
        return {"error": f"Task {task_id} is already {task.status.value} (a final "
                         "state); its progress and result are frozen. Use "
                         "action='execute' to run it again."}
    if status in ("running", "queued"):
        return {"error": f"Status '{status}' is set by the executor; use "
                         "action='execute' instead."}

    progress = kwargs.get("progress")
    if progress is not None:
        if isinstance(progress, bool) or not isinstance(progress, (int, float)):
            return {"error": "Invalid progress: must be a number (0.0-1.0, or 0-100)"}
        if isinstance(progress, int) and progress > 1:
            progress = progress / 100.0
        progress = max(0.0, min(1.0, float(progress)))

    fields = {k: v for k, v in (("status", status), ("progress", progress),
                                ("result", kwargs.get("result"))) if v is not None}
    try:
        t = await tm.edit_task(task_id, **fields)
    except ValueError as exc:
        return {"error": str(exc)}
    return {"task_id": task_id, "status": t.status.value, "progress": t.progress}


# --- List ---

@tool(name="task_list",
      description="List tasks with optional filters.",
      llm_visible=False,
      parameters=[
          ToolParameter(name="session_id", type="string", required=False, description="Filter by session ID"),
          ToolParameter(name="status", type="string", required=False,
                        enum=["pending", "queued", "running", "completed", "failed", "cancelled", "paused"],
                        description="Filter by status"),
          ToolParameter(name="kind", type="string", required=False, description="ai or script", enum=["ai", "script"]),
          ToolParameter(name="parent_task_id", type="string", required=False,
                        description="Only list the sub-tasks of this parent task"),
          ToolParameter(name="limit", type="integer", required=False, default=50, description="Max results"),
      ])
async def task_list(ctx, **kwargs) -> Dict:
    tm = _get_tm(ctx)
    if not tm:
        return {"error": "Task system is not available in this environment."}
    parent = kwargs.get("parent_task_id") or None
    tasks = await tm.list_tasks(
        session_id=kwargs.get("session_id"), status=kwargs.get("status"),
        kind=kwargs.get("kind"), limit=kwargs.get("limit", 50),
        parent_task_id=parent, include_subtasks=parent is None,
    )
    return {
        "tasks": [
            {"task_id": t.task_id, "title": t.title, "status": t.status.value,
             "kind": t.kind.value, "progress": t.progress, "parent_task_id": t.parent_task_id,
             "script_path": t.script_path, "schedule": t.schedule.to_dict() if t.schedule else None}
            for t in tasks
        ],
        "total": len(tasks),
    }


# --- Get ---

@tool(name="task_get",
      description="Get detailed information about a specific task.",
      llm_visible=False,
      parameters=[ToolParameter(name="task_id", type="string", required=True, description="Task ID")])
async def task_get(ctx, **kwargs) -> Dict:
    tm = _get_tm(ctx)
    if not tm:
        return {"error": "Task system is not available in this environment."}
    t = await tm.get_task(kwargs.get("task_id", ""))
    if not t:
        return {"error": f"Task {kwargs.get('task_id')} not found"}
    return t.to_dict()


# --- Delete ---

@tool(name="task_delete",
      description="Delete a task and its sub-tasks recursively.",
      llm_visible=False,
      parameters=[ToolParameter(name="task_id", type="string", required=True, description="Task ID")])
async def task_delete(ctx, **kwargs) -> Dict:
    tm = _get_tm(ctx)
    if not tm:
        return {"error": "Task system is not available in this environment."}
    tid = kwargs.get("task_id", "")
    ok = await tm.delete_task(tid)
    return {"task_id": tid, "deleted": ok}


# --- Execute ---

@tool(name="task_execute",
      description="Start executing a pending task immediately.",
      llm_visible=False,
      parameters=[ToolParameter(name="task_id", type="string", required=True, description="Task ID")])
async def task_execute(ctx, **kwargs) -> Dict:
    tm = _get_tm(ctx)
    if not tm:
        return {"error": "Task system is not available in this environment."}
    task_id = kwargs.get("task_id", "")
    task = await tm.get_task(task_id)
    if not task:
        return {"error": f"Task not found: {task_id}"}
    if task.status in (TaskStatus.RUNNING, TaskStatus.QUEUED):
        return {"task_id": task_id, "status": task.status.value,
                "note": "Already in flight; nothing to start."}
    previous = task.status
    t = await tm.submit_task(task_id, restart=True)
    out = {"task_id": t.task_id, "status": t.status.value, "submitted": True}
    if previous.is_terminal:
        out["note"] = f"Task was {previous.value}; submitted for background execution."
    return out


# --- Cancel ---

@tool(name="task_cancel",
      description="Cancel a running task.",
      llm_visible=False,
      parameters=[ToolParameter(name="task_id", type="string", required=True, description="Task ID")])
async def task_cancel(ctx, **kwargs) -> Dict:
    tm = _get_tm(ctx)
    if not tm:
        return {"error": "Task system is not available in this environment."}
    tid = kwargs.get("task_id", "")
    ok = await tm.cancel_task(tid)
    return {"task_id": tid, "cancelled": ok}


# --- Complete Step ---

@tool(name="task_complete_step",
      description="Mark a step within a task as completed. step_id matches task creation indexing (1-based).",
      llm_visible=False,
      parameters=[
          ToolParameter(name="task_id", type="string", required=True, description="Task ID"),
          ToolParameter(name="step_id", type="integer", required=True, description="Step ID (1-based, as given at creation)"),
          ToolParameter(name="result", type="string", required=False, description="Step result description"),
      ])
async def task_complete_step(ctx, **kwargs) -> Dict:
    tm = _get_tm(ctx)
    if not tm:
        return {"error": "Task system is not available in this environment."}
    task_id = kwargs.get("task_id", "")
    step_id = kwargs.get("step_id", 0)
    if not await tm.complete_step(task_id, step_id, kwargs.get("result", "")):
        return {"error": f"Step {step_id} not found in task {kwargs.get('task_id')}"}
    return {"task_id": kwargs.get("task_id"), "step_id": step_id, "status": "completed"}


# --- Create Sub-Task ---

@tool(name="task_create_sub",
      description="Create a sub-task under a parent. Parent is paused until sub-tasks complete.",
      llm_visible=False,
      parameters=[
          ToolParameter(name="parent_task_id", type="string", required=True, description="Parent task ID"),
          ToolParameter(name="title", type="string", required=True, description="Sub-task title"),
          ToolParameter(name="description", type="string", required=False, description="Sub-task description"),
          ToolParameter(name="kind", type="string", required=False, default="ai",
                        description="Sub-task type: ai or script", enum=["ai", "script"]),
          ToolParameter(name="script_path", type="string", required=False, description="Script path (script tasks)"),
          ToolParameter(name="prompt", type="string", required=False, description="AI prompt (AI tasks)"),
      ])
async def task_create_sub(ctx, **kwargs) -> Dict:
    tm = _get_tm(ctx)
    if not tm:
        return {"error": "Task system is not available in this environment."}
    parent = await tm.get_task(kwargs.get("parent_task_id", ""))
    if not parent:
        return {"error": f"Parent task not found: {kwargs.get('parent_task_id')}"}
    t = await tm.create_sub_task(
        parent_task_id=kwargs.get("parent_task_id", ""),
        title=kwargs.get("title", ""),
        description=kwargs.get("description", ""),
        kind=kwargs.get("kind", "ai"),
        script_path=kwargs.get("script_path"),
        steps=kwargs.get("steps"),
        prompt=kwargs.get("prompt"),
    )
    return {"sub_task_id": t.task_id, "title": t.title, "status": t.status.value,
            "parent_task_id": t.parent_task_id, "parent_status": parent.status.value,
            "note": "The parent waits for its sub-tasks: call action='execute' on "
                    "the parent to run the pending ones first."}


# --- LLM-facing AI task creation and management ---

@tool(name="task_manager",
      description=(
          "Manage persistent background tasks. For Python script creation use script_task_create instead. "
          "create: supply title and prompt for an AI job. For scheduled or recurring work ALWAYS include schedule. "
          "Omit schedule for manual execution. Check the returned schedule and task_id. "
          "notification_targets: check channels and recipients first. For empty channels ask the user to message the bot and refresh. Never infer a recipient from history. Ask if ambiguous. "
          "create_notify: create AI task with notification. For scripts pass notification to script_task_create. "
          "configure_notify: replace notification settings for task_id. "
          "get: inspect one task, next run and last outcome. list: optionally filter by kind, status or parent_task_id. "
          "execute: start a saved task or rerun a finished task only on request. cancel: stop a task and its children. "
          "update: change progress/result/status of an unfinished task. "
          "create_sub: add an AI child with parent_task_id, title and prompt; its parent waits for it."
      ),
      security_profile=SecurityProfile.NONE,
      compress_strategy=CompressStrategy.DEFAULT,
      suggested_category=SuggestedCategory.SAFE,
      dangerous_actions=("execute", "create_notify", "configure_notify", "notification_targets"),
      parameters=[
          ToolParameter(name="action", type="string", required=True,
                        enum=["create", "get", "update", "list", "execute", "cancel", "create_sub",
                              "create_notify", "configure_notify", "notification_targets"],
                        description="Operation to perform"),
          ToolParameter(name="task_id", type="string", required=False, description="Task ID for get/update/execute/cancel"),
          ToolParameter(name="parent_task_id", type="string", required=False, description="Parent ID for create_sub or list"),
          ToolParameter(name="title", type="string", required=False, description="Required task title for create/create_sub"),
          ToolParameter(name="description", type="string", required=False, description="Task description"),
          ToolParameter(name="prompt", type="string", required=False, description="Full instructions for the AI to run later"),
          _STEPS,
          *_EXECUTION,
          ToolParameter(name="kind", type="string", required=False, enum=["ai", "script"], description="Filter for list only"),
          ToolParameter(name="status", type="string", required=False,
                        enum=[s.value for s in TaskStatus], description="Status filter (list) or new status (update)"),
          ToolParameter(name="progress", type="number", required=False, description="Progress 0.0-1.0 (update)"),
          ToolParameter(name="result", type="string", required=False, description="Result text (update)"),
      ])
async def task_manager(ctx, **kwargs) -> Dict:
    """Keep script creation behind its own approval and reject misplaced parameters."""
    action = str(kwargs.pop("action", "") or "").strip()
    if not action:
        return {"error": "action is required"}
    try:
        if action == "notification_targets":
            from boarai.core.notification import inventory
            _only(kwargs, set())
            return await inventory(getattr(ctx, "session_id", None))
        if action == "configure_notify":
            _only(kwargs, {"task_id", "notification"})
            tm = _get_tm(ctx)
            if not tm or not isinstance(kwargs.get("notification"), dict):
                raise ValueError("Task manager and notification settings required")
            task = await tm.edit_task(_text(kwargs, "task_id"), notification=kwargs["notification"])
            if not task:
                raise ValueError("Task not found")
            return {"task_id": task.task_id, "notification": task.notification}
        if action == "create" and "notification" in kwargs:
            raise ValueError("Use create_notify for notification delivery")
        if action == "create_notify":
            if not isinstance(kwargs.get("notification"), dict):
                raise ValueError("Missing notification settings")
            action = "create"
        if action in ("create", "create_sub"):
            if kwargs.get("kind", "ai") != "ai" or {"script_path", "filename", "source", "script_args"} & kwargs.keys():
                return {"error": "Use script_task_create with title, filename and source (or use_existing=true)."}
            if "prompt" in kwargs:
                _text(kwargs, "prompt")
            if "description" in kwargs and not isinstance(kwargs["description"], str):
                raise ValueError("description must be a string")
            fields = {"title", "description", "kind", "prompt", "steps"}
            if action == "create":
                _only(kwargs, fields | {p.name for p in _EXECUTION})
                return await task_create(ctx, **kwargs)
            _only(kwargs, fields | {"parent_task_id"})
            _text(kwargs, "parent_task_id")
            _text(kwargs, "title")
            _text({"prompt": kwargs.get("prompt") or kwargs.get("description")}, "prompt")
            return await task_create_sub(ctx, **kwargs)
        if action == "list":
            _only(kwargs, {"parent_task_id", "status", "kind"})
            if "kind" in kwargs and kwargs["kind"] not in ("ai", "script"):
                raise ValueError("kind must be ai or script")
            if "status" in kwargs:
                TaskStatus(kwargs["status"])
            return await task_list(ctx, **kwargs)
        if action not in ("get", "update", "execute", "cancel"):
            return {"error": f"Unknown action: {action}"}
        kwargs["task_id"] = _text(kwargs, "task_id")
        if action == "update":
            _only(kwargs, {"task_id", "status", "progress", "result"})
            return await task_update(ctx, **kwargs)
        _only(kwargs, {"task_id"})
        if action == "execute":
            return await task_execute(ctx, **kwargs)
        if action == "cancel":
            return await task_cancel(ctx, **kwargs)

        tm = _get_tm(ctx)
        if not tm:
            return {"error": "Task system is not available in this environment."}
        task = await tm.get_task(kwargs["task_id"])
        if not task:
            return {"error": f"Task not found: {kwargs['task_id']}"}
        summary = task.to_summary_dict()
        # Recipient identifiers are returned by approved notification actions only.
        cfg = summary.pop("notification", None)
        summary["notification_enabled"] = bool(cfg)
        if task.run_history:
            summary["last_run"] = task.run_history[-1].to_dict()
            summary["last_run"]["deliveries"] = [
                {"status": d["status"]} for d in task.run_history[-1].deliveries]
        return {"task": summary}
    except (ValueError, TypeError, OSError, OverflowError, RuntimeError) as exc:
        return {"error": str(exc)}
