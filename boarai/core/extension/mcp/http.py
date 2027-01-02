"""Streamable HTTP and explicit legacy HTTP+SSE transports for MCP."""

from __future__ import annotations

import asyncio
import json
from urllib.parse import urljoin, urlsplit

import aiohttp

from .client import MAX_FRAME, MCPClient, MCPClientError, MCPTransportError


async def _events(stream):
    """Read bounded SSE records, including large images and multi-line data."""
    event, data, size = "message", [], 0
    pending = bytearray()
    async for chunk in stream.iter_chunked(65536):
        pieces = chunk.split(b"\n")
        for i, piece in enumerate(pieces):
            pending.extend(piece)
            if size + len(pending) > MAX_FRAME:
                raise MCPClientError("MCP event exceeds 24 MiB")
            if i == len(pieces) - 1:
                break
            line = bytes(pending).rstrip(b"\r")
            pending.clear()
            if not line:
                if data:
                    yield event, b"\n".join(data).decode("utf-8")
                event, data, size = "message", [], 0
                continue
            field, _, value = line.partition(b":")
            value = value.removeprefix(b" ")
            if field == b"event":
                event = value.decode("utf-8")
            elif field == b"data":
                data.append(value)
                size += len(value) + 1
    if pending or data:
        raise MCPTransportError("MCP event stream ended mid-record")


async def _json_response(response):
    data = bytearray()
    async for chunk in response.content.iter_chunked(65536):
        if len(data) + len(chunk) > MAX_FRAME:
            raise MCPClientError("MCP response exceeds 24 MiB")
        data.extend(chunk)
    return json.loads(data)


class HTTPMCPClient(MCPClient):
    def __init__(self, url: str, headers: dict[str, str] | None = None,
                 timeout: float = 30.0, tool_timeout: float = 120.0, *,
                 legacy_sse: bool = False):
        super().__init__(timeout, tool_timeout)
        self._url = url
        self._headers = dict(headers or {})
        self._legacy = legacy_sse
        self._post_url = url
        self._session_id = ""
        self._http: aiohttp.ClientSession | None = None
        self._listener: asyncio.Task | None = None
        self._endpoint = asyncio.Event()

    def _request_headers(self) -> dict:
        headers = {**self._headers, "Accept": "application/json, text/event-stream"}
        if self.protocol_version and not self._legacy:
            headers["MCP-Protocol-Version"] = self.protocol_version
        if self._session_id:
            headers["Mcp-Session-Id"] = self._session_id
        return headers

    async def _open(self) -> None:
        self._session_id = ""
        self._endpoint.clear()
        self._http = aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=None, sock_connect=self.timeout),
            trust_env=False, cookie_jar=aiohttp.DummyCookieJar(),
        )
        if self._legacy:
            self._listener = asyncio.create_task(self._listen())
            await self._endpoint.wait()
            if self.disconnected.is_set():
                raise MCPTransportError("Cannot establish MCP SSE endpoint")

    def _on_ready(self) -> None:
        tools = self.capabilities.get("tools")
        if not self._legacy and isinstance(tools, dict) and tools.get("listChanged"):
            self._listener = asyncio.create_task(self._listen())

    async def _listen(self) -> None:
        """Optional server push on HTTP. Legacy SSE requires a persistent GET."""
        try:
            async with self._http.get(
                self._url, headers={**self._request_headers(), "Accept": "text/event-stream"},
                allow_redirects=False,
            ) as response:
                if response.status != 200 or response.content_type != "text/event-stream":
                    return
                async for event, data in _events(response.content):
                    if event == "endpoint" and self._legacy and not self._endpoint.is_set():
                        target = urljoin(self._url, data)
                        src, dst = urlsplit(self._url), urlsplit(target)
                        if (src.scheme, src.netloc) != (dst.scheme, dst.netloc):
                            raise MCPTransportError("Refused cross-origin SSE endpoint")
                        self._post_url = target
                        self._endpoint.set()
                    elif event == "message" and data.strip():
                        await self._dispatch(json.loads(data))
        except (aiohttp.ClientError, OSError, ValueError, MCPClientError, asyncio.TimeoutError):
            pass  # process death and disconnects are handled by the connection owner
        finally:
            if self._legacy:
                self._lost("MCP SSE stream disconnected")
                self._endpoint.set()

    async def _send(self, frame: dict) -> None:
        if not self._http or self._http.closed:
            raise MCPTransportError("MCP HTTP session is closed")
        is_request = "id" in frame and "method" in frame
        try:
            async with self._http.post(
                self._post_url, json=frame, headers=self._request_headers(),
                allow_redirects=False,
            ) as response:
                if not 200 <= response.status < 300:
                    # Response bodies and request URLs may contain credentials.
                    error = f"MCP HTTP {response.status}"
                    if response.status in (401, 403, 404, 410) or response.status >= 500:
                        raise MCPTransportError(error)
                    raise MCPClientError(error)
                if frame.get("method") == "initialize" and not self._legacy:
                    sid = response.headers.get("Mcp-Session-Id", "")
                    if len(sid) > 4096 or any(not 33 <= ord(c) <= 126 for c in sid):
                        raise MCPClientError("Invalid MCP session ID")
                    self._session_id = sid
                if not is_request or self._legacy:
                    return
                rid = frame["id"]
                if response.content_type == "text/event-stream":
                    async for event, data in _events(response.content):
                        if event == "message" and data.strip():
                            if await self._dispatch(json.loads(data), rid):
                                return
                    raise MCPTransportError("MCP stream closed before reply")
                if response.content_type != "application/json":
                    raise MCPClientError("Expected MCP JSON or SSE response")
                if not await self._dispatch(await _json_response(response), rid):
                    raise MCPClientError("MCP response ID does not match the request")
        except asyncio.TimeoutError:
            raise
        except (aiohttp.ClientError, OSError) as error:
            raise MCPTransportError(f"MCP connection failed ({type(error).__name__})") from error
        except (ValueError, UnicodeError) as error:
            raise MCPClientError("Invalid MCP JSON or event stream") from error

    async def _close(self) -> None:
        if self._listener:
            self._listener.cancel()
            await asyncio.gather(self._listener, return_exceptions=True)
            self._listener = None
        http, self._http = self._http, None
        if http is None:
            return
        try:
            if self._session_id:
                # Termination is optional on the server (405 is permitted).
                async with http.delete(
                    self._url, headers=self._request_headers(), allow_redirects=False,
                    timeout=aiohttp.ClientTimeout(total=min(self.timeout, 2.0)),
                ):
                    pass
        except (asyncio.TimeoutError, aiohttp.ClientError, OSError):
            pass
        finally:
            await http.close()
            self._session_id = ""
