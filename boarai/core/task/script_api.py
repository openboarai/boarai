"""Authenticated script editor and per-attempt consoles for the task API."""

import asyncio
import logging
from urllib.parse import quote

import aiofiles
from aiohttp import web

from .run_files import diagnosis, older_runs, read_run, retired_run, run_path
from .scripts import ScriptConflict

logger = logging.getLogger(__name__)


def register_script_routes(app, api):
    library = api._task_manager.scripts

    def route(method, path):
        def register(callback):
            async def handle(request):
                try:
                    body = {}
                    if method != "GET":
                        if request.content_type != "application/json":
                            raise ValueError("Expected application/json")
                        body = await request.json()
                        if not isinstance(body, dict):
                            raise ValueError("Expected an object")
                    result = await callback(request, body)
                    if isinstance(result, web.StreamResponse):
                        return result
                    response = api._ok(result)
                    response.headers["Cache-Control"] = "no-store"
                    return response
                except ScriptConflict as exc:
                    return api._err(409, "SCRIPT_CONFLICT", str(exc))
                except (FileNotFoundError, NotADirectoryError, IsADirectoryError):
                    return api._err(404, "NOT_FOUND", "Script, task or run not found")
                except (ValueError, KeyError, TypeError) as exc:
                    return api._err(400, "INVALID_REQUEST", str(exc))
                except OSError:
                    logger.exception("Task file operation failed")
                    return api._err(500, "STORAGE_ERROR", "Task file operation failed")
            app.router.add_route(method, path, handle)
            return callback
        return register

    @route("GET", "/api/notifications/targets")
    async def targets(request, _):
        from ..notification import inventory
        from ..extension.manager import get_extension_manager

        result = await inventory(sessions=api._task_manager._session_manager)
        manager = get_extension_manager()
        known = {c["source_id"] for c in result["channels"]}
        for records, state in ((manager.list_discovered_disabled(), "inactive"),
                               (manager.list_failed(), "loadError")):
            for row in records:
                name = row.get("name")
                if row.get("extension_type") == "channel" and name and name not in known:
                    known.add(name)
                    result["channels"].append(dict(source_id=name, channel_name=name, status=state))
        return result

    @route("POST", "/api/notifications/test")
    async def test_notification(request, body):
        from ..notification import deliver, validate
        cfg = await validate({"targets": [body["target"]]})
        state = await deliver(cfg["targets"][0], "BoarAI · 通知测试 / Test notification")
        return {"status": state}

    @route("POST", "/api/tasks/{task_id}/runs/{run_id}/retry-notification")
    async def retry_notification(request, body):
        await api._task_manager.notifications.retry(
            request.match_info["task_id"], request.match_info["run_id"], body["index"])
        return {"queued": True}

    @route("GET", "/api/task-scripts")
    async def scripts(request, _):
        if "name" in request.query:
            return await library.read(request.query["name"])
        return await library.list()

    @route("POST", "/api/task-scripts")
    async def create(_, body):
        return await library.save(body["name"], body["source"])

    @route("PUT", "/api/task-scripts")
    async def edit(_, body):
        if not body.get("revision"):
            raise ValueError("A revision is required")
        return await library.save(body["name"], body["source"], body["revision"])

    @route("DELETE", "/api/task-scripts")
    async def delete(_, body):
        trash_id = await library.delete(body["name"], body["revision"])
        return {"deleted": True, "trash_id": trash_id}

    @route("POST", "/api/task-scripts/check")
    async def check(_, body):
        return await library.check(body["source"])

    @route("POST", "/api/task-scripts/test")
    async def test(_, body):
        timeout = int(body.get("timeout_seconds", 60))
        if not 1 <= timeout <= 300:
            raise ValueError("Trial timeout must be 1-300 seconds")
        name = body.get("name") or "draft.py"
        task = await library.create_task(
            name=name, source=body["source"], title=f"[Test] {name[:180]}", trial=True,
            script_args=body.get("script_args"), timeout_seconds=timeout,
        )
        return task.to_summary_dict()

    @route("GET", "/api/tasks/{task_id}/runs")
    async def older(request, _):
        task = await api._task_manager.get_task(request.match_info["task_id"])
        if not task:
            raise FileNotFoundError
        offset = int(request.query.get("offset", 0))
        return await asyncio.to_thread(older_runs, library.root, task.task_id, offset)

    async def lookup(task, rid):
        if not task:
            raise FileNotFoundError
        if rid == "latest":
            rid = task.active_run_id or (task.run_history[-1].run_id if task.run_history else None)
        if not rid:
            return None
        if rid == task.active_run_id:
            return {"run_id": rid, "status": task.status.value, "error": task.error,
                    "started_at": task.started_at.isoformat() if task.started_at else None}
        for record in reversed(task.run_history):
            if record.run_id == rid:
                return record.to_dict()
        return await asyncio.to_thread(retired_run, library.root, task.task_id, rid)

    base = "/api/tasks/{task_id}/runs/{run_id}"

    @route("GET", base)
    async def console(request, _):
        task = await api._task_manager.get_task(request.match_info["task_id"])
        run = await lookup(task, request.match_info["run_id"])
        output = {"task_status": task.status.value, "run": run}
        if run:
            rid = run["run_id"]
            if run["status"] == "failed":
                run["diagnosis"] = diagnosis(run.get("error"), run.get("exit_code"))
            output.update(await asyncio.to_thread(
                read_run, library.root, task.task_id, rid, task.active_run_id == rid,
            ))
        return output

    @route("GET", base + "/download")
    async def download(request, _):
        task = await api._task_manager.get_task(request.match_info["task_id"])
        record = await lookup(task, request.match_info["run_id"])
        if not record:
            raise FileNotFoundError
        rid = record["run_id"]
        file = request.query.get("file")
        if file is not None and task.active_run_id == rid:
            raise ScriptConflict("Files are available when the run finishes")
        suffix = "files/" + file if file is not None else "console.log"
        path = await asyncio.to_thread(run_path, library.root, task.task_id, rid, suffix)
        async with aiofiles.open(path, "rb") as stream:
            response = web.StreamResponse(headers={
                "Cache-Control": "no-store",
                "Content-Type": "application/octet-stream",
                "X-Content-Type-Options": "nosniff",
                "Content-Disposition": "attachment; filename*=UTF-8''" + quote(path.name),
            })
            await response.prepare(request)
            while chunk := await stream.read(128 * 1024):
                await response.write(chunk)
            await response.write_eof()
            return response
