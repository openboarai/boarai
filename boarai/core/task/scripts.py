"""Managed Python sources. Only trusted operators should run scripts."""

import asyncio
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tokenize
import uuid

from boarai.core.runtime.atomic_write import write_text_atomic
from boarai.core.trash import get_trash_manager

MAX_SOURCE = 512 * 1024
_RESERVED = re.compile(r"^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)", re.I)


async def file_operation(func, *args, **kwargs):
    """Join mutating I/O before releasing a lock or honouring cancellation."""
    work = asyncio.create_task(asyncio.to_thread(func, *args, **kwargs))
    try:
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        await asyncio.gather(work, return_exceptions=True)
        raise


class ScriptConflict(ValueError):
    """The script exists, has changed, or is still referenced."""


def safe_path(root: Path, relative: str) -> Path:
    """Reject non-portable names and links at every level, including junctions."""
    if not isinstance(relative, str) or not relative or len(relative) > 512:
        raise ValueError("Invalid file name")
    path = root
    for part in relative.split("/"):
        if (not part or part.endswith((".", " ")) or _RESERVED.match(part)
                or re.search(r'[\\:*?"<>|\x00-\x1f]', part)):
            raise ValueError("Invalid file name")
        path = path / part
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        if (stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400
                or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode))
                or (stat.S_ISREG(info.st_mode) and info.st_nlink != 1)):
            raise ValueError("Only regular files and directories are supported")
    return path


def is_trial(name):
    return isinstance(name, str) and bool(re.fullmatch(r"\.boar-trial-[0-9a-f-]{36}\.py", Path(name or "").name, re.I))


def script_name(name: str) -> str:
    if (not isinstance(name, str) or len(name) > 180 or name != name.strip()
            or not name.lower().endswith(".py") or any(p.startswith(".") for p in name.split("/"))):
        raise ValueError("Expected a relative Python file name ending in .py")
    return name


def source_bytes(source: str) -> bytes:
    if not isinstance(source, str) or not source.strip() or "\0" in source:
        raise ValueError("Expected non-empty Python source")
    data = source.encode("utf-8")
    if len(data) > MAX_SOURCE:
        raise ValueError("Maximum script size is 512 KiB")
    try:
        encoding, _ = tokenize.detect_encoding(io.BytesIO(data).readline)
    except SyntaxError as exc:
        raise ValueError(str(exc)) from exc
    if encoding not in ("utf-8", "utf-8-sig"):
        raise ValueError("Save the script as UTF-8")
    return data


# Compile bytes with the same Python as the executor. Keep compiler failures,
# deep recursion and source encoding declarations out of the server process.
_CHECK = """
import json, sys
try:
    compile(sys.stdin.buffer.read(), '<script>', 'exec')
except SyntaxError as exc:
    print(json.dumps(dict(valid=False, message=exc.msg, line=exc.lineno, column=exc.offset)))
else:
    print(json.dumps(dict(valid=True)))
"""


def check_source(source: str) -> dict:
    data = source_bytes(source)
    try:
        result = subprocess.run(
            [sys.executable, "-I", "-S", "-c", _CHECK], input=data, capture_output=True,
            timeout=8, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except subprocess.TimeoutExpired as exc:
        raise ValueError("Syntax check timed out") from exc
    if result.returncode:
        raise ValueError("Python could not compile this script")
    return json.loads(result.stdout)


def validate_arguments(args, env=None):
    def valid(value):
        return isinstance(value, str) and "\0" not in value

    if args is not None and (not isinstance(args, list) or not all(map(valid, args))):
        raise ValueError("script_args must be an array of strings")
    if env is not None and (not isinstance(env, dict) or any(
            not valid(k) or not k or "=" in k or not valid(v) for k, v in env.items())):
        raise ValueError("script_env must contain string keys and values")


class ScriptLibrary:
    def __init__(self, manager):
        self.manager = manager
        self._lock = asyncio.Lock()
        self._compilers = asyncio.Semaphore(2)

    async def check(self, source):
        async with self._compilers:
            return await asyncio.to_thread(check_source, source)

    async def _validate(self, source):
        checked = await self.check(source)
        if not checked["valid"]:
            raise ValueError(f"Line {checked['line']}, column {checked['column']}: {checked['message']}")

    @property
    def root(self):
        return self.manager.storage_path

    def _path(self, name):
        return safe_path(self.root, "scripts/" + script_name(name))

    def _list(self):
        base = safe_path(self.root, "scripts")
        names = []
        for folder, dirs, files in os.walk(base):
            def allowed(part):
                relative = (Path(folder) / part).relative_to(base).as_posix()
                try:
                    safe_path(self.root, "scripts/" + relative)
                    return not part.startswith(".")
                except (OSError, ValueError):
                    return False

            dirs[:] = [d for d in dirs if allowed(d)]
            for part in files:
                if part.lower().endswith(".py") and allowed(part):
                    names.append((Path(folder) / part).relative_to(base).as_posix())
        return sorted(names, key=str.casefold)

    async def list(self):
        return await asyncio.to_thread(self._list)

    def _read(self, name):
        path = self._path(name)
        with path.open("rb") as handle:
            data = handle.read(MAX_SOURCE + 1)
        if len(data) > MAX_SOURCE:
            raise ValueError("Maximum script size is 512 KiB")
        return dict(name=name, source=data.decode("utf-8-sig"), revision=hashlib.sha256(data).hexdigest())

    async def read(self, name):
        return await asyncio.to_thread(self._read, name)

    def _write(self, name, source, revision=None, trial=False):
        data = source_bytes(source)
        path = safe_path(self.root, "scripts/" + name) if trial else self._path(name)
        if revision is None:
            if path.exists():
                raise ScriptConflict("Script already exists")
        elif not revision or self._read(name)["revision"] != revision:
            raise ScriptConflict("Script changed. Reload before saving")
        path.parent.mkdir(parents=True, exist_ok=True)
        write_text_atomic(path, source)
        return dict(name=name, revision=hashlib.sha256(data).hexdigest())

    async def save(self, name, source, revision=None):
        script_name(name)
        await self._validate(source)
        async with self._lock, self.manager._lock:
            return await file_operation(self._write, name, source, revision)

    async def delete(self, name, revision):
        async with self._lock, self.manager._lock:
            previous = await self.read(name)
            if not revision or previous["revision"] != revision:
                raise ScriptConflict("Script changed. Reload before deleting")
            tasks = await self.manager.list_tasks(include_subtasks=True, limit=None)
            for task in tasks:
                if task.script_path and Path(task.script_path.strip()).as_posix().casefold() == name.casefold():
                    raise ScriptConflict(f"Script is used by task {task.title}")
            trash_id = await get_trash_manager().trash_file(self._path(name), {"reason": "Task script"})
            if not trash_id:
                raise OSError("Could not recycle script")
            return trash_id

    async def create_from_existing(self, *, name, title, **options):
        """Bind a verified library file without overwriting it or racing an edit/delete."""
        async with self._lock:
            script = await self.read(name)
            await self._validate(script["source"])
            return await self.manager.create_task(
                title=title, kind="script", script_path=name, session_mode="manual",
                script_revision=script["revision"], **options,
            )

    async def create_task(self, *, name, source, title, trial=False, **options):
        """Create-only. A trial uses a private copy, even for an unsaved buffer."""
        if not isinstance(title, str) or not title.strip():
            raise ValueError("Task title is required")
        script_name(name)
        await asyncio.to_thread(self._path, name)
        await self._validate(source)
        if trial:
            # Keep __file__'s directory and local imports identical to the saved script.
            name = Path(name).with_name(f".boar-trial-{uuid.uuid4()}.py").as_posix()
        created = False

        def write():
            nonlocal created
            self._write(name, source, None, trial)
            created = True

        async with self._lock:
            try:
                await file_operation(write)
                task = await self.manager.create_task(
                    title=title, kind="script", script_path=name, session_mode="manual", _trial=trial, **options,
                )
            except (Exception, asyncio.CancelledError):
                # A notification may have failed after a successful commit.
                if created and not any(t.script_path == name for t in self.manager._tasks.values()):
                    await asyncio.to_thread(safe_path(self.root, "scripts/" + name).unlink, missing_ok=True)
                raise
        if trial:
            await self.manager.execute_task(task.task_id)
        return task
