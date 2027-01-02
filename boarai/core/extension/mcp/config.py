"""MCP server settings shared by manifest loading, verification and the panel."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

_NAME = re.compile(r"[a-zA-Z0-9_-]{1,48}")
_RESERVED = {
    "accept", "content-type", "content-length", "connection", "host",
    "mcp-session-id", "mcp-protocol-version", "transfer-encoding",
}
SERVER_KEYS = {
    "name", "type", "transport", "command", "args", "env", "cwd", "timeout",
    "tool_timeout", "url", "headers", "enabled", "disabledTools",
}


@dataclass
class ContributedMCPServer:
    name: str
    command: str = ""
    args: list[str] = field(default_factory=list)
    env: dict[str, str] = field(default_factory=dict, repr=False)
    cwd: str | None = None
    timeout: float = 30.0
    tool_timeout: float = 120.0
    url: str = field(default="", repr=False)
    headers: dict[str, str] = field(default_factory=dict, repr=False)
    transport: str = ""
    enabled: bool = True
    disabled_tools: list[str] = field(default_factory=list)

    def __post_init__(self) -> None:
        if not self.transport:
            self.transport = "http" if self.url else "stdio"

    @classmethod
    def parse(cls, item: Any) -> ContributedMCPServer:
        if not isinstance(item, dict):
            raise ValueError("expected a server object")
        name = item.get("name")
        if not isinstance(name, str) or not _NAME.fullmatch(name):
            raise ValueError("name must contain 1–48 letters, digits, underscores or hyphens")
        command, url = item.get("command", ""), item.get("url", "")
        if not isinstance(command, str) or not isinstance(url, str):
            raise ValueError("command and url must be strings")
        command, url = command.strip(), url.strip()
        if bool(command) == bool(url):
            raise ValueError("supply exactly one of command or url")
        kind = item.get("transport") or item.get("type") or ("http" if url else "stdio")
        if kind in ("streamable-http", "streamable_http", "streamableHttp"):
            kind = "http"
        if kind not in ("http", "sse", "stdio") or (kind == "stdio") != bool(command):
            raise ValueError("transport does not match command or url")
        if url:
            try:
                parts = urlsplit(url)
                if (parts.scheme not in ("https", "http") or not parts.hostname
                        or parts.username is not None or parts.fragment or parts.port == 0
                        or re.search(r"[\s\\\x00-\x1f]", url)):
                    raise ValueError
            except ValueError:
                raise ValueError("invalid HTTP(S) URL; omit credentials and fragments") from None
            if any(item.get(k) for k in ("args", "cwd", "env")):
                raise ValueError("args, cwd and env require stdio")
        elif item.get("headers"):
            raise ValueError("headers require HTTP or SSE")
        args, cwd = item.get("args", []), item.get("cwd")
        if not isinstance(args, list) or any(not isinstance(a, (str, int, float)) for a in args):
            raise ValueError("args must be an array of arguments")
        if cwd is not None and not isinstance(cwd, str):
            raise ValueError("cwd must be a string")
        env, headers = item.get("env", {}), item.get("headers", {})
        for key, values in (("headers", headers), ("env", env)):
            if not isinstance(values, dict) or any(
                not isinstance(k, str) or not k or not isinstance(v, (str, float, int))
                for k, v in values.items()
            ):
                raise ValueError(f"{key} must be a string map")
        if any(k.lower() in _RESERVED or not re.fullmatch(r"[A-Za-z0-9_-]+", k)
               or re.search(r"[\r\n\x00]", str(v)) for k, v in headers.items()):
            raise ValueError("invalid or reserved HTTP header")
        enabled, disabled = item.get("enabled", True), item.get("disabledTools", [])
        if not isinstance(enabled, bool) or not isinstance(disabled, list) or any(
            not isinstance(t, str) or not t for t in disabled
        ):
            raise ValueError("enabled must be boolean and disabledTools a list of names")

        def seconds(key: str, default: float) -> float:
            raw = item.get(key, default)
            try:
                n = float(raw)
                if not isinstance(raw, bool) and math.isfinite(n) and n > 0:
                    return n
            except (TypeError, ValueError, OverflowError):
                pass
            raise ValueError(f"{key} must be a positive finite number of seconds")

        return cls(
            name=name, command=command, args=[str(a) for a in args], cwd=cwd,
            env={k: str(v) for k, v in env.items()},
            timeout=seconds("timeout", 30), tool_timeout=seconds("tool_timeout", 120),
            url=url, headers={k: str(v) for k, v in headers.items()},
            transport=kind, enabled=enabled, disabled_tools=list(disabled),
        )

    def public_dict(self) -> dict[str, Any]:
        """Contribution summaries never expose tokens, process args or env values."""
        return {
            "name": self.name, "transport": self.transport, "enabled": self.enabled,
            "timeout": self.timeout, "tool_timeout": self.tool_timeout,
            "disabledTools": self.disabled_tools,
        }
