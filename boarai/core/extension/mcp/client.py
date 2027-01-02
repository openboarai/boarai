"""MCP protocol shared by stdio, Streamable HTTP and legacy SSE transports."""

from __future__ import annotations

import asyncio
import itertools
import json
import logging
import os
import shutil
import sys
from typing import Any

from .config import ContributedMCPServer

logger = logging.getLogger(__name__)

PROTOCOL_VERSION = "2025-06-18"
SUPPORTED_VERSIONS = {PROTOCOL_VERSION, "2025-11-25", "2025-03-26", "2024-11-05"}
MAX_FRAME = 24 * 1024 * 1024
MAX_PAGES = 100


class MCPClientError(Exception):
    """A protocol or remote method error."""


class MCPTransportError(MCPClientError):
    """The connection is unusable. Never replay the failed tool call."""


class MCPRemoteError(MCPClientError):
    def __init__(self, error: dict):
        self.code = error.get("code")
        super().__init__(f"MCP error {self.code}: {str(error.get('message', ''))[:1000]}")


class MCPClient:
    """One session. Each response settles exactly one waiter, even out of order."""

    def __init__(self, timeout: float = 30.0, tool_timeout: float = 120.0) -> None:
        self.timeout = timeout
        self.tool_timeout = tool_timeout
        self.protocol_version = ""
        self.server_info: dict = {}
        self.capabilities: dict = {}
        self.instructions = ""
        self._next_id = itertools.count(1)
        self._pending: dict[int, asyncio.Future] = {}
        self._closed = True
        self._ready = False
        self._lifecycle = asyncio.Lock()
        self.idle = asyncio.Event()
        self.idle.set()
        self.disconnected = asyncio.Event()
        self.tools_changed = asyncio.Event()

    @property
    def running(self) -> bool:
        return self._ready and not self._closed and not self.disconnected.is_set()

    async def start(self) -> None:
        from boarai.core import __version__

        async with self._lifecycle:
            if self.running:
                return
            if not self._closed:
                await self._shutdown()
            self._closed = False
            self.disconnected.clear()
            self.tools_changed.clear()
            self.protocol_version = ""
            try:
                await asyncio.wait_for(self._open(), self.timeout)
                result = await self._rpc("initialize", {
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "boarai", "version": str(__version__)},
                })
                version = result.get("protocolVersion")
                if not isinstance(version, str) or version not in SUPPORTED_VERSIONS:
                    raise MCPClientError("Unsupported or missing MCP protocol version")
                self.protocol_version = version
                self.capabilities = result.get("capabilities", {})
                self.server_info = result.get("serverInfo", {})
                if not isinstance(self.capabilities, dict) or not isinstance(self.server_info, dict):
                    raise MCPClientError("Invalid MCP initialize result")
                self.instructions = str(result.get("instructions") or "")[:4096]
                await asyncio.wait_for(
                    self._send({"jsonrpc": "2.0", "method": "notifications/initialized"}),
                    self.timeout,
                )
                self._ready = True
                self._on_ready()
            except BaseException as error:
                await self._shutdown()
                if isinstance(error, asyncio.TimeoutError):
                    raise MCPTransportError("MCP connection timed out") from error
                raise

    def _on_ready(self) -> None:
        """Transport-specific optional server notifications."""

    async def close(self) -> None:
        async with self._lifecycle:
            await self._shutdown()

    async def _shutdown(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._ready = False
        self._lost("MCP client closed")
        # Cancellation during a refresh/retry must still reap children and close sockets.
        cleanup = asyncio.create_task(self._close())
        try:
            await asyncio.shield(cleanup)
        except asyncio.CancelledError:
            await cleanup
            raise

    def _lost(self, reason: str) -> None:
        self.disconnected.set()
        self.idle.set()
        for waiter in list(self._pending.values()):
            if not waiter.done():
                waiter.set_exception(MCPTransportError(reason))

    async def _dispatch(self, msg: Any, expected_id: int | None = None) -> bool:
        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
            raise MCPClientError("Invalid JSON-RPC message")
        rid = msg.get("id")
        if "method" in msg:
            if "id" not in msg:
                if msg["method"] == "notifications/tools/list_changed":
                    self.tools_changed.set()
                return False
            # A server request can have the same id as an outstanding client request.
            reply = {"jsonrpc": "2.0", "id": rid}
            if msg["method"] == "ping":
                reply["result"] = {}
            else:
                reply["error"] = {"code": -32601, "message": "Method not supported"}
            await asyncio.wait_for(self._send(reply), self.timeout)
            return False
        if type(rid) is not int or (expected_id is not None and rid != expected_id):
            return False
        waiter = self._pending.get(rid)
        if waiter is None or waiter.done():
            return False  # late response to a cancelled request
        if isinstance(msg.get("error"), dict):
            waiter.set_exception(MCPRemoteError(msg["error"]))
        elif not isinstance(msg.get("result"), dict):
            waiter.set_exception(MCPClientError("Missing or invalid JSON-RPC result"))
        else:
            waiter.set_result(msg["result"])
        return True

    async def _rpc(self, method: str, params: dict, *, timeout: float | None = None) -> dict:
        if self._closed or self.disconnected.is_set():
            raise MCPTransportError("MCP client is disconnected")
        rid = next(self._next_id)
        waiter = asyncio.get_running_loop().create_future()
        self._pending[rid] = waiter
        self.idle.clear()
        seconds = timeout if timeout is not None else self.timeout

        async def exchange():
            await self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
            return await waiter

        try:
            return await asyncio.wait_for(exchange(), seconds)
        except asyncio.TimeoutError as error:
            raise MCPClientError(f"MCP timeout ({seconds:g}s) on {method}") from error
        except MCPTransportError as error:
            self._lost(str(error))
            raise
        finally:
            self._pending.pop(rid, None)
            if not self._pending:
                self.idle.set()
            if not waiter.done():
                waiter.cancel()
            elif not waiter.cancelled():
                waiter.exception()  # send may have failed concurrently with a disconnect

    async def _list(self, method: str, key: str) -> list[dict]:
        seen: set[str] = set()
        items = []
        params = {}
        for _ in range(MAX_PAGES):
            page = await self._rpc(method, params)
            batch = page.get(key)
            if not isinstance(batch, list) or any(not isinstance(i, dict) for i in batch):
                raise MCPClientError(f"Invalid {method} response")
            items.extend(batch)
            cursor = page.get("nextCursor")
            if cursor is None or cursor == "":
                return items
            if not isinstance(cursor, str) or cursor in seen:
                raise MCPClientError(f"Invalid or repeated {method} cursor")
            seen.add(cursor)
            params = {"cursor": cursor}
        raise MCPClientError(f"Too many pages in {method}")

    async def list_tools(self) -> list[dict]:
        return await self._list("tools/list", "tools")

    async def list_resources(self) -> list[dict]:
        return await self._list("resources/list", "resources")

    async def list_resource_templates(self) -> list[dict]:
        return await self._list("resources/templates/list", "resourceTemplates")

    async def read_resource(self, uri: str) -> dict:
        return await self._rpc("resources/read", {"uri": uri}, timeout=self.tool_timeout)

    async def list_prompts(self) -> list[dict]:
        return await self._list("prompts/list", "prompts")

    async def get_prompt(self, name: str, arguments: dict | None = None) -> dict:
        return await self._rpc("prompts/get", {"name": name, "arguments": arguments or {}},
                               timeout=self.tool_timeout)

    async def ping(self) -> None:
        await self._rpc("ping", {})

    async def call_tool(self, name: str, arguments: dict, *, timeout: float | None = None) -> dict:
        result = await self._rpc("tools/call", {"name": name, "arguments": arguments or {}},
                                 timeout=self.tool_timeout if timeout is None else timeout)
        blocks = result.get("content", [])
        if not isinstance(blocks, list) or not all(isinstance(b, dict) for b in blocks):
            raise MCPClientError("Invalid tools/call content")
        if "content" not in result and "structuredContent" not in result:
            raise MCPClientError("MCP tool returned no content")
        parts = [str(b.get("text", "")) for b in blocks if b.get("type") == "text"]
        out = {"content": "\n".join(parts), "is_error": bool(result.get("isError", False))}
        if "structuredContent" in result:
            out["structuredContent"] = result["structuredContent"]
        extra = [b for b in blocks if b.get("type") != "text"]
        if extra:
            out["blocks"] = extra
        return out

    async def _open(self) -> None:
        raise NotImplementedError

    async def _close(self) -> None:
        raise NotImplementedError

    async def _send(self, frame: dict) -> None:
        raise NotImplementedError


class StdioMCPClient(MCPClient):
    """One subprocess with exactly one stdout reader and serialized writes."""

    def __init__(self, command: str, args: list[str] | None = None,
                 env: dict[str, str] | None = None, cwd: str | None = None,
                 timeout: float = 30.0, tool_timeout: float = 120.0):
        super().__init__(timeout, tool_timeout)
        self._command = command
        self._args = list(args or [])
        self._env = env
        self._cwd = cwd
        self._proc: asyncio.subprocess.Process | None = None
        self._tasks: list[asyncio.Task] = []
        self._write_lock = asyncio.Lock()

    async def _open(self) -> None:
        kwargs = {}
        command = self._command
        if sys.platform == "win32":
            kwargs["creationflags"] = 0x08000000  # CREATE_NO_WINDOW
            # CreateProcess does not search PATHEXT for npx.cmd and similar launchers.
            if not os.path.dirname(command):
                command = shutil.which(command, path=(self._env or {}).get("PATH")) or command
        try:
            self._proc = await asyncio.create_subprocess_exec(
                command, *self._args, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                env={**os.environ, **self._env} if self._env else None,
                cwd=self._cwd, limit=MAX_FRAME, **kwargs,
            )
        except (OSError, ValueError) as error:
            raise MCPTransportError(f"Cannot start MCP process ({type(error).__name__})") from error
        self._tasks = [asyncio.create_task(self._read(self._proc.stdout)),
                       asyncio.create_task(self._drain(self._proc.stderr))]

    async def _read(self, stream):
        try:
            while line := await stream.readline():
                try:
                    msg = json.loads(line)
                except (UnicodeDecodeError, ValueError):
                    continue  # tolerate a launcher banner
                if isinstance(msg, dict) and msg.get("jsonrpc") == "2.0":
                    await self._dispatch(msg)
        except Exception as error:
            logger.debug("MCP stdout stopped (%s)", type(error).__name__)
        finally:
            self._lost("MCP process closed stdout")

    @staticmethod
    async def _drain(stream):
        # Fixed chunks also drain stderr containing a single very long line.
        while await stream.read(16384):
            pass

    async def _send(self, frame: dict) -> None:
        data = (json.dumps(frame, ensure_ascii=False) + "\n").encode()
        async with self._write_lock:
            proc = self._proc
            if not proc or not proc.stdin or proc.returncode is not None:
                raise MCPTransportError("MCP process not running")
            try:
                proc.stdin.write(data)
                await proc.stdin.drain()
            except (OSError, RuntimeError) as error:
                raise MCPTransportError("MCP process pipe closed") from error

    async def _close(self) -> None:
        proc, self._proc = self._proc, None
        try:
            if proc and proc.returncode is None:
                if proc.stdin:
                    proc.stdin.close()
                for action in (None, proc.terminate, proc.kill):
                    try:
                        if action:
                            action()
                        await asyncio.wait_for(proc.wait(), 0.5 if not action else 2.0)
                        break
                    except asyncio.TimeoutError:
                        continue
                    except ProcessLookupError:
                        break
        finally:
            for task in self._tasks:
                task.cancel()
            await asyncio.gather(*self._tasks, return_exceptions=True)
            self._tasks.clear()


def create_client(server: ContributedMCPServer) -> MCPClient:
    if server.transport == "stdio":
        return StdioMCPClient(server.command, server.args, server.env, server.cwd,
                              server.timeout, server.tool_timeout)
    from .http import HTTPMCPClient

    return HTTPMCPClient(server.url, server.headers, server.timeout, server.tool_timeout,
                         legacy_sse=server.transport == "sse")
