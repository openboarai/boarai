"""Per-extension MCP connections. A single supervisor owns each registration set."""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from . import bridge
from .client import MCPClient, MCPClientError, MCPRemoteError, MCPTransportError, create_client
from .config import ContributedMCPServer

logger = logging.getLogger(__name__)

HEALTH_INTERVAL = 60.0
RETRY_INITIAL = 3.0
RETRY_MAX = 60.0
STARTUP_GRACE = 2.0


async def discover(client: MCPClient) -> list[tuple[dict, str]]:
    caps = client.capabilities
    tools = []
    # Several older servers expose tools without a capabilities declaration.
    if "tools" in caps or not ("resources" in caps or "prompts" in caps):
        tools.extend((tool, "") for tool in await client.list_tools())
    tools.extend(bridge.extra_operations(caps))
    return tools


class MCPConnection:
    def __init__(self, api: Any, config: ContributedMCPServer) -> None:
        self.config = config
        self.api = api
        self.client: MCPClient | None = None
        self._task: asyncio.Task | None = None
        self._first_attempt = asyncio.Event()
        self._registered: dict[str, Any] = {}
        self.available: list[str] = []
        self.status = "disabled" if not config.enabled else "connecting"
        self.error = ""
        self._stopping = False

    def start(self) -> None:
        if self.config.enabled and self._task is None:
            self._task = asyncio.create_task(self._run(), name=f"mcp:{self.config.name}")
        else:
            self._first_attempt.set()

    async def wait_ready(self) -> None:
        await self._first_attempt.wait()

    async def close(self) -> None:
        self._stopping = True
        if self._task and not self._task.done():
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
        self._task = None
        await self._disconnect()
        self.status = "stopped"
        self._first_attempt.set()

    def snapshot(self) -> dict:
        return {
            **self.config.public_dict(), "status": self.status, "error": self.error,
            "tools": list(self._registered), "available": list(self.available),
            "protocol": self.client.protocol_version if self.client else "",
        }

    async def _remove(self, name: str) -> None:
        owned = self._registered.pop(name)
        # Never unregister a tool another extension took over during a reload.
        if self.api._tools.get_tool(name) is owned:
            await self.api.unregister_tool(name)

    async def _sync(self, client: MCPClient) -> None:
        entries = await discover(client)
        wanted = {}
        available = {}
        problems = []
        for tool, operation in entries:
            name = tool.get("name")
            if not isinstance(name, str) or not name:
                problems.append("invalid tool name")
                continue
            if name in available:
                problems.append("duplicate tool name")
                continue
            available[name] = None
            if name in self.config.disabled_tools:
                continue
            ident = bridge.tool_id(self.config.name, name)
            try:
                definition = bridge.definition(ident, tool, self.config.tool_timeout)
            except (TypeError, ValueError):
                problems.append(f"{ident}: invalid schema")
                continue
            wanted[ident] = (definition, name, operation)
        for ident, registered in list(self._registered.items()):
            if ident not in wanted or registered.definition != wanted[ident][0]:
                await self._remove(ident)
        for ident, (definition, name, operation) in wanted.items():
            if ident in self._registered:
                continue
            forward = bridge.handler(client, name, ident, operation)
            try:
                self._registered[ident] = await self.api.register_tool(definition, forward)
            except BaseException as error:
                # ToolRegistry inserts before awaiting its registration event. If it
                # was interrupted there, remove only the entry we just installed.
                partial = self.api._tools.get_tool(ident)
                if partial is not None and partial.handler is forward:
                    await self.api.unregister_tool(ident)
                if not isinstance(error, Exception):
                    raise
                problems.append(f"{ident}: {type(error).__name__}")
        self.available = list(available)
        self.error = ", ".join(problems)[:512]
        if problems:
            logger.warning("MCP %s: %s", self.config.name, self.error)

    async def _disconnect(self) -> None:
        for ident in list(self._registered):
            try:
                await self._remove(ident)
            except Exception as error:
                logger.warning("Cannot remove %s (%s)", ident, type(error).__name__)
        if self.client:
            await self.client.close()
            self.client = None

    async def _watch(self, client: MCPClient) -> None:
        ping_supported = True
        while client.running:
            events = [asyncio.create_task(event.wait()) for event in
                      (client.disconnected, client.tools_changed)]
            try:
                done, _ = await asyncio.wait(events, timeout=HEALTH_INTERVAL,
                                             return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in events:
                    task.cancel()
                await asyncio.gather(*events, return_exceptions=True)
            # A single-threaded stdio server cannot process a ping while doing
            # useful work. Never cut a valid tool call short with a health probe.
            await client.idle.wait()
            if not client.running:
                break
            if client.tools_changed.is_set() or (not done and not ping_supported):
                client.tools_changed.clear()
                await self._sync(client)
            elif not done:
                try:
                    await client.ping()
                except MCPRemoteError as error:
                    if error.code != -32601:
                        raise
                    ping_supported = False
        raise MCPTransportError("MCP disconnected")

    async def _run(self) -> None:
        backoff = RETRY_INITIAL
        while not self._stopping:
            try:
                self.status = "connecting"
                self.client = client = create_client(self.config)
                await client.start()
                await self._sync(client)
                self.status = "connected"
                self._first_attempt.set()
                backoff = RETRY_INITIAL
                logger.info("MCP %s connected (%d tools)", self.config.name, len(self._registered))
                await self._watch(client)
            except Exception as error:
                self.status = "retrying"
                # A remote error's message can contain credentials or user content.
                if isinstance(error, MCPRemoteError):
                    self.error = f"MCP error {error.code}"
                elif isinstance(error, MCPClientError):
                    self.error = str(error)
                else:
                    self.error = type(error).__name__
                logger.warning("MCP %s: %s, retry in %gs", self.config.name, self.error, backoff)
            finally:
                await self._disconnect()
                self._first_attempt.set()
            if not self._stopping:
                await asyncio.sleep(backoff)
                backoff = min(RETRY_MAX, backoff * 2)


class MCPManager:
    """Manage a set of servers without holding up unrelated extension startup."""

    def __init__(self, api: Any) -> None:
        self.api = api
        self.connections: dict[str, MCPConnection] = {}
        self._lock = asyncio.Lock()

    async def configure(self, servers: list[ContributedMCPServer], *, restart: str = "") -> None:
        desired = {s.name: s for s in servers}
        async with self._lock:
            stale = [entry for key, entry in self.connections.items()
                     if desired.get(key) != entry.config or key == restart]
            if stale:
                await asyncio.gather(*(entry.close() for entry in stale))
                for entry in stale:
                    self.connections.pop(entry.config.name, None)
            fresh = []
            for key, server in desired.items():
                if key not in self.connections:
                    entry = self.connections[key] = MCPConnection(self.api, server)
                    entry.start()
                    fresh.append(entry)
            if fresh:
                try:
                    await asyncio.wait_for(
                        asyncio.gather(*(entry.wait_ready() for entry in fresh)), STARTUP_GRACE,
                    )
                except asyncio.TimeoutError:
                    pass  # slow services finish connecting in their own supervisors

    async def close(self) -> None:
        await self.configure([])

    def snapshots(self) -> list[dict]:
        return [s.snapshot() for s in self.connections.values()]
