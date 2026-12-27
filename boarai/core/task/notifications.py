"""Per-run transactional outbox. Only the task commit writes the initial snapshot."""

import asyncio
import logging
from dataclasses import replace
from datetime import datetime

from .. import notification
from . import events

logger = logging.getLogger(__name__)


def prepare(task, record, result):
    cfg = task.notification
    if not cfg or not cfg.get("enabled") or record.status not in cfg.get("events", []):
        return
    label = {"completed": "✅ 执行成功", "failed": "❌ 执行失败", "cancelled": "已取消"}[record.status]
    text = f"{label} · {task.title}\n{record.completed_at:%Y-%m-%d %H:%M:%S}"
    if record.started_at:
        text += f" · {max(0, (record.completed_at - record.started_at).total_seconds()):.1f}s"
    if cfg["content_mode"] != "status":
        if record.status == "completed":
            body = notification.redact(result.output)
            if cfg["content_mode"] == "summary" and len(body) > 500:
                body = body[:500] + "…"
        else:
            body = notification.redact(result.error)[:500]
        if body:
            text += "\n\n" + body
    record.notice_text = notification.redact(text)
    record.deliveries = [dict(t, status="pending", attempts=0, mode=cfg["content_mode"]) for t in cfg["targets"]]


class TaskNotifications:
    def __init__(self, manager):
        self.manager = manager
        self.jobs = {}
        self.limit = asyncio.Semaphore(8)

    def schedule(self, task, record):
        for index, item in enumerate(record.deliveries):
            job = (task.task_id, record.run_id, index)
            if item["status"] in ("pending", "sending") and job not in self.jobs and not self.manager._stopping:
                self.jobs[job] = asyncio.create_task(self._worker(job))

    def _find(self, job):
        tid, rid, index = job
        task = self.manager._tasks.get(tid)
        if task and tid not in self.manager._deleting:
            for record in task.run_history:
                if record.run_id == rid and 0 <= index < len(record.deliveries):
                    return task, record, record.deliveries[index]
        raise ValueError("Delivery no longer available")

    @staticmethod
    def _allowed(task, record, item):
        config = task.notification
        return bool(config and config.get("enabled") and record.status in config.get("events", []) and
                    config["content_mode"] == item["mode"] and
                    any(notification.key(t) == notification.key(item) for t in config["targets"]))

    async def _change(self, job, expected, state, *, reset=False):
        async with self.manager._lock:
            task, record, item = self._find(job)
            if item["status"] not in expected:
                raise ValueError("Delivery already processed")
            if state in ("sending", "pending") and not self._allowed(task, record, item):
                if reset:
                    raise ValueError("Destination no longer configured")
                state = "disabled"
            updated = dict(item, status=state, updated_at=datetime.now().isoformat(),
                           attempts=0 if reset else item["attempts"] + int(state == "sending"))
            items = record.deliveries.copy()
            items[job[2]] = updated
            clear = all(d["status"] in ("sent", "disabled") for d in items)
            new = replace(record, deliveries=items, notice_text="" if clear else record.notice_text)
            history = [new if r is record else r for r in task.run_history]
            await self.manager._commit(task, replace(task, run_history=history))
        return task, new, updated

    async def retry(self, tid, rid, index):
        job = (tid, rid, index)
        if type(index) is not int or job in self.jobs:
            raise ValueError("Invalid or busy delivery")
        task, record, _ = await self._change(job, ("failed", "unavailable", "unknown"), "pending", reset=True)
        self.schedule(task, record)

    async def _worker(self, job):
        try:
            task, record, item = self._find(job)
            if item["status"] == "sending":
                # Restart during network I/O: an automatic replay could duplicate a message.
                await self._change(job, ("sending",), "unknown")
                return
            while not self.manager._stopping:
                async with self.limit:
                    task, record, item = await self._change(job, ("pending",), "sending")
                    if item["status"] != "sending":
                        return
                    def allowed():
                        return (not self.manager._stopping and job[0] not in self.manager._deleting
                                and self.manager._tasks.get(job[0]) is task and self._allowed(task, record, item))

                    state = await notification.deliver(item, record.notice_text, allowed=allowed)
                    again = state in ("failed", "unavailable") and item["attempts"] < 3
                    await self._change(job, ("sending",), "pending" if again else state)
                if not again:
                    return
                await asyncio.sleep(2 ** (item["attempts"] + 1))
        except ValueError:
            return  # task removed
        except Exception:
            logger.exception("Could not persist notification for %s", job)
        finally:
            self.jobs.pop(job, None)
            task = self.manager._tasks.get(job[0])
            if task and not self.manager._stopping:
                await events.publish_task_updated(task)

    async def stop(self):
        jobs = list(self.jobs.values())
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)
        self.jobs.clear()
