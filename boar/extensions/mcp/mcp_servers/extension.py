"""User-configured MCP servers, managed through the existing extension settings API."""

from __future__ import annotations

import asyncio
import json
import logging
from urllib.parse import urlsplit

from boarai.core.extension import ExtensionBase
from boarai.core.extension.mcp import ContributedMCPServer, create_client, MCPClientError
from boarai.core.extension.mcp.client import MCPRemoteError
from boarai.core.extension.mcp.manager import discover
from boarai.core.runtime import get_data_dir, write_text_atomic_async

logger = logging.getLogger(__name__)


class MCPServers(ExtensionBase):
    @property
    def manifest(self):
        return self._manifest

    async def initialize(self, api=None):
        self._lock = asyncio.Lock()
        self._active = False
        self._path = get_data_dir() / "config" / "mcp.json"
        self._issues = []
        api.register_settings_action("manage", self.manage, label="Connection status",
                                     label_i18n={"zh": "连接状态"}, timeout=35)

    def _read(self):
        try:
            data = json.loads(self._path.read_text(encoding="utf-8-sig"))
        except FileNotFoundError:
            return {"mcpServers": {}}
        except (ValueError, OSError):
            raise ValueError("Cannot read config/mcp.json. Check its JSON syntax and permissions.") from None
        if not isinstance(data, dict) or not isinstance(data.get("mcpServers"), dict):
            raise ValueError("Expected an mcpServers object in config/mcp.json")
        return data

    @staticmethod
    def _parse(name, raw, *, from_panel=False):
        if not isinstance(raw, dict):
            raise ValueError("Expected a server object")
        server = ContributedMCPServer.parse({**raw, "name": name})
        if from_panel and server.transport == "stdio":
            raise ValueError("Local commands can only be configured on disk")
        return server

    async def _apply(self, data, restart=""):
        servers = []
        self._issues = []
        for name, raw in data["mcpServers"].items():
            try:
                servers.append(self._parse(name, raw))
            except ValueError as error:
                self._issues.append(f"{str(name)[:48]}: {error}")
        if self._active:
            await self.api.mcp.configure(servers, restart=restart)

    async def start(self):
        async with self._lock:
            self._active = True
            try:
                await self._apply(await asyncio.to_thread(self._read))
            except ValueError as error:
                self._issues = [str(error)]
            for issue in self._issues:
                logger.warning("MCP configuration: %s", issue)

    async def stop(self):
        async with self._lock:
            self._active = False
            await self.api.close_mcp()

    async def cleanup(self):
        await self.stop()

    def _status_payload(self):
        rows = []
        for entry in self.api.mcp.connections.values():
            cfg = entry.config
            snapshot = entry.snapshot()
            # Never send headers, subprocess arguments or URL query secrets to the page.
            if cfg.url:
                url = urlsplit(cfg.url)
                snapshot["address"] = f"{url.scheme}://{url.netloc}"
                if not url.query and not cfg.headers:
                    snapshot["url"] = cfg.url
            rows.append(snapshot)
        summary = [{"label": row["name"], "value": row["status"]} for row in rows]
        return {"ok": True, "view": [{"type": "kv", "rows": summary,
                                      "servers": rows, "issues": self._issues}]}

    @staticmethod
    async def _test(server):
        client = create_client(server)
        try:
            await client.start()
            tools = await discover(client)
            return {"ok": True, "view": [{"type": "kv", "protocol": client.protocol_version,
                                          "tools": [str(t.get("name", "")) for t, _ in tools]}]}
        finally:
            await client.close()

    async def manage(self, ctx):
        """Settings actions expose discovery only, never a tool-execution shortcut."""
        params = ctx.get("params") or {}
        op = params.get("op", "status")
        name = params.get("name", "")
        if not self._active:
            return {"ok": False, "message": "Enable the MCP extension first."}
        if op == "status":
            return self._status_payload()
        try:
            if op == "test":
                server = self._parse(name, params.get("server"), from_panel=True)
                return await asyncio.wait_for(self._test(server), 20)
            async with self._lock:
                if not self._active:
                    raise ValueError("MCP extension is disabled")
                data = await asyncio.to_thread(self._read)
                entries = data["mcpServers"]
                if not isinstance(name, str):
                    raise ValueError("Invalid server name")
                if op == "import":
                    incoming = params.get("mcpServers")
                    if not isinstance(incoming, dict) or not incoming or len(incoming) > 64:
                        raise ValueError("Expected 1–64 entries in mcpServers")
                    for key, raw in incoming.items():
                        self._parse(key, raw, from_panel=True)
                        if key in entries:
                            raise ValueError("A server with that name already exists")
                    entries.update(incoming)
                elif op == "save":
                    raw = params.get("server")
                    self._parse(name, raw, from_panel=True)
                    if name in entries:
                        current = self._parse(name, entries[name])
                        if not params.get("edit") or not current.url:
                            raise ValueError("A server with that name already exists")
                        if current.headers or urlsplit(current.url).query:
                            raise ValueError("Edit this protected connection in config/mcp.json")
                        raw = {**entries[name], **raw}
                        self._parse(name, raw, from_panel=True)
                    entries[name] = raw
                elif op != "reload":
                    if name not in entries:
                        raise ValueError("Unknown MCP server")
                    server = self._parse(name, entries[name])
                    if op == "restart":
                        if not server.enabled:
                            raise ValueError("Server is disabled")
                    elif server.transport == "stdio":
                        raise ValueError("Edit local commands in config/mcp.json")
                    elif op == "remove":
                        del entries[name]
                    elif op == "enable" and isinstance(params.get("enabled"), bool):
                        entries[name]["enabled"] = params["enabled"]
                    elif op == "tools":
                        entries[name]["disabledTools"] = params.get("disabledTools")
                        self._parse(name, entries[name])
                    else:
                        raise ValueError("Invalid operation")
                if op not in ("reload", "restart"):
                    self._path.parent.mkdir(parents=True, exist_ok=True)
                    await write_text_atomic_async(
                        self._path, json.dumps(data, ensure_ascii=False, indent=2) + "\n",
                    )
                await self._apply(data, restart=name if op == "restart" else "")
                return self._status_payload()
        except asyncio.TimeoutError:
            return {"ok": False, "message": "Connection test timed out"}
        except MCPRemoteError as error:
            return {"ok": False, "message": f"MCP error {error.code}"}
        except (ValueError, MCPClientError) as error:
            return {"ok": False, "message": str(error)}
        except OSError:
            return {"ok": False, "message": "Cannot write config/mcp.json"}
