"""Per-attempt console and artifact storage for script tasks."""

import asyncio
import codecs
import json
import os
from pathlib import Path
import re
import uuid

from boarai.core.runtime.atomic_write import write_text_atomic
from boarai.core.trash import get_trash_manager
from .scripts import file_operation, is_trial, safe_path

MAX_LOG = 8 * 1024 * 1024
MAX_FILES = 500
MAX_BYTES = 512 * 1024 * 1024
TAIL = 64 * 1024


def diagnosis(error, exit_code=None):
    """Stable categories for the UI. Keep the original traceback separately."""
    if not isinstance(error, str) or not error:
        return None
    line = re.findall(r'File "[^"\n]+", line (\d+)', error)
    category = "exit" if exit_code not in (0, None) else "reported"
    for token, code in (
        ("Script timed out", "timeout"), ("Script not found", "missing"),
        ("ModuleNotFoundError", "import"), ("ImportError", "import"),
        ("PermissionError", "permission"), ("FileNotFoundError", "file"),
        ("SyntaxError", "syntax"), ("IndentationError", "syntax"),
        ("No space left on device", "disk"),
        ("Traceback (most recent call last)", "exception"),
    ):
        if token in error:
            category = code
            break
    return {"category": category, "line": line[-1] if line else None}


def run_path(root, tid, rid, suffix=""):
    if str(uuid.UUID(tid)) != tid or str(uuid.UUID(rid)) != rid:
        raise ValueError("Invalid task or run ID")
    return safe_path(root, f"runs/{tid}/{rid}" + ("/" + suffix if suffix else ""))


def _scan(root, subdir):
    """Only regular files. Bound tree traversal even for generated directories."""
    base = safe_path(root, subdir)
    entries = {}
    remaining = 10000
    for folder, dirs, files in os.walk(base):
        remaining -= len(dirs) + len(files)
        if remaining < 0:
            return entries, True
        file_names = set(files)
        for part in dirs[:] + files:
            relative = (Path(folder) / part).relative_to(base).as_posix()
            try:
                path = safe_path(root, subdir + "/" + relative)
                if part in file_names:
                    st = path.stat()
                    entries[relative] = (st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_ino)
            except (ValueError, OSError):
                if part in dirs:
                    dirs.remove(part)
    return entries, False


class RunFiles:
    """Keep the existing task workspace for scripts that use state across runs."""

    def __init__(self, root, task):
        self.root = root
        self.tid = task.task_id
        self.rid = task.active_run_id
        self.work = f"output/{self.tid}"
        self.lock = asyncio.Lock()
        self.decoders = {key: codecs.getincrementaldecoder("utf-8")("replace")
                         for key in ("stdout", "stderr")}
        self.remaining = MAX_LOG
        self.channel = "stdout"
        self.failure = None
        self.warning = None

    def start(self):
        folder = run_path(self.root, self.tid, self.rid)
        folder.mkdir(parents=True, exist_ok=False)
        (folder / "files").mkdir()
        (folder / "console.log").touch(exist_ok=False)
        self.before, self.partial = _scan(self.root, self.work)

    def _append(self, data):
        with run_path(self.root, self.tid, self.rid, "console.log").open("ab") as log:
            log.write(data)

    async def write(self, channel, chunk):
        if not self.remaining or self.failure:
            return
        text = self.decoders[channel].decode(chunk, final=not chunk)
        if not text:
            return
        async with self.lock:
            if not self.remaining or self.failure:
                return
            if self.channel != channel:
                self.channel = channel
                text = f"\n[{channel}] " + text
            data = text.encode("utf-8")
            if len(data) >= self.remaining:
                data = data[:self.remaining].decode("utf-8", "ignore").encode() + b"\n[log truncated]\n"
                self.remaining = 0
                self.warning = "log"
            else:
                self.remaining -= len(data)
            try:
                await file_operation(self._append, data)
            except (OSError, ValueError) as exc:
                # Keep draining both pipes even when the disk is full.
                self.failure = str(exc)

    def finish(self, declared, reason):
        """Snapshot changed files and explicit OUTPUT_FILEs, including partial failures."""
        after, partial = _scan(self.root, self.work)
        base = safe_path(self.root, self.work)
        requested = [Path(path).relative_to(base).as_posix() for path in declared]
        changed = [name for name, stamp in after.items() if self.before.get(name) != stamp]
        paths = []
        remaining = MAX_BYTES
        skipped = self.partial or partial
        for name in dict.fromkeys(requested + changed):
            if name not in after or len(paths) >= MAX_FILES or after[name][0] > remaining:
                skipped = True
                continue
            try:
                src = safe_path(self.root, self.work + "/" + name)
                dst = run_path(self.root, self.tid, self.rid, "files/" + name)
                dst.parent.mkdir(parents=True, exist_ok=True)
                size = after[name][0]
                with src.open("rb") as source, dst.open("xb") as target:
                    # Bound the copy even if an external writer appends more data.
                    left = size
                    while left:
                        data = source.read(min(left, 1024 * 1024))
                        if not data:
                            skipped = True
                            break
                        target.write(data)
                        left -= len(data)
                remaining -= size
                paths.append(str(dst))
            except (FileNotFoundError, PermissionError, ValueError):
                skipped = True
        if skipped:
            self.warning = "files"
            self._append(b"\n[archive incomplete: missing file or limit reached]\n")
        if reason and not reason.startswith("[stderr]"):
            self._append(("\n[task] " + reason + "\n").encode("utf-8", "replace"))
        return paths


def read_run(root, tid, rid, active):
    path = run_path(root, tid, rid, "console.log")
    if not path.is_file():
        return {"log": "", "available": False, "files": []}
    with path.open("rb") as log:
        length = log.seek(0, os.SEEK_END)
        log.seek(max(0, length - TAIL))
        text = log.read(TAIL).decode("utf-8", "ignore")
    entries = {} if active else _scan(root, f"runs/{tid}/{rid}/files")[0]
    return {
        "available": True, "log": text, "log_size": length, "tail": length > TAIL,
        "files": [{"name": name, "size": stamp[0]} for name, stamp in sorted(entries.items())],
    }


def retire_record(root, tid, record):
    """Keep older script attempts addressable without growing the task JSON."""
    path = run_path(root, tid, record.run_id, "record.json")
    if path.parent.is_dir():
        write_text_atomic(path, json.dumps(record.to_dict()))


def retired_run(root, tid, rid):
    path = run_path(root, tid, rid, "record.json")
    with path.open("rb") as file:
        row = json.loads(file.read(256 * 1024))
    if not isinstance(row, dict) or row.get("run_id") != rid:
        raise ValueError("Invalid run record")
    return row


def older_runs(root, tid, offset):
    if str(uuid.UUID(tid)) != tid or offset < 0:
        raise ValueError("Invalid task or offset")
    parent = safe_path(root, f"runs/{tid}")
    rows = []
    if parent.is_dir():
        for folder in parent.iterdir():
            try:
                record = run_path(root, tid, folder.name, "record.json")
                if record.is_file():
                    rows.append((record.stat().st_mtime_ns, folder.name))
            except (OSError, ValueError):
                continue
    rows.sort(reverse=True)
    results = []
    for _, rid in rows[offset:offset + 50]:
        try:
            results.append(retired_run(root, tid, rid))
        except (OSError, ValueError):
            continue
    return {"runs": results, "more": len(rows) > offset + 50}


async def cleanup_runs(root, task):
    tid = task.task_id
    if str(uuid.UUID(tid)) != tid:
        return
    trash = get_trash_manager()
    folder = await asyncio.to_thread(safe_path, root, f"runs/{tid}")
    if folder.is_dir() and not await trash.trash_task_runs(folder):
        raise OSError("Could not recycle task run archive")
    if is_trial(task.script_path):
        source = await asyncio.to_thread(safe_path, root, "scripts/" + task.script_path)
        if source.exists() and not await trash.trash_file(source, {"reason": "Script trial"}):
            raise OSError("Could not recycle trial source")
