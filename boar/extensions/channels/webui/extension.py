"""
BoarAi WebUI Extension - Web interface.

Provides a web-based user interface with HTTP routes.
Uses the extension HTTP route registration system.

Features:
- HTTP route registration
- Web interface serving
- EventBus integration for message passing
- Static file serving for CSS, JavaScript, and assets
"""

import asyncio
import gzip
import html
import logging
import re
from pathlib import Path
from typing import Any, Dict, Optional

from aiohttp import web

from boarai.core.event import Event, EventType
from boarai.core.extension import ExtensionBase, ExtensionManifest, ExtensionStatus

logger = logging.getLogger(__name__)

# Get the directory containing this file
_CURRENT_DIR = Path(__file__).parent
_STATIC_DIR = _CURRENT_DIR / "static"

# Static asset cache: {resolved_path_str: (mtime_ns, size, etag, raw, gz)}.
# Assets carry no version query (project convention), so every request must
# revalidate — the ETag turns that into a 304 with an empty body instead of a
# full re-transfer, and the pre-gzipped copy cuts first-load bytes (~4-5x on
# JS). Only compressible text assets up to _STATIC_CACHE_MAX_BYTES are held;
# entries refresh automatically when mtime/size change. The catch-all also
# serves OTHER extensions' assets, so the entry count is bounded (LRU evict)
# and a separate total-bytes budget stops many small files from piling up.
# Dict writes are idempotent under the GIL, so no lock is needed.
_STATIC_CACHE: Dict[str, tuple] = {}
_STATIC_CACHE_MAX_BYTES = 2 * 1024 * 1024          # per-file ceiling
_STATIC_CACHE_MAX_ENTRIES = 256                     # LRU bound
_STATIC_CACHE_TOTAL_BUDGET = 32 * 1024 * 1024       # sum(raw+gz) ceiling
_STATIC_CACHE_TOTAL = 0
_COMPRESSIBLE_TYPES = {
    'text/html', 'text/css', 'application/javascript',
    'application/json', 'image/svg+xml',
}


def _load_static_asset(path: Path, compressible: bool) -> tuple:
    """Read (or hit the in-memory cache for) one static asset.

    Returns (etag, raw_bytes, gz_bytes_or_None). Runs in a worker thread via
    asyncio.to_thread. Cache validity is mtime+size based, so an edited file
    is picked up on the next request without a restart.
    """
    global _STATIC_CACHE_TOTAL
    stat = path.stat()
    key = str(path)
    cached = _STATIC_CACHE.get(key)
    etag = f'"{stat.st_size}-{int(stat.st_mtime_ns)}"'
    if cached is not None and cached[0] == stat.st_mtime_ns and cached[1] == stat.st_size:
        # Refresh LRU recency (dict preserves insertion order).
        _STATIC_CACHE.pop(key, None)
        _STATIC_CACHE[key] = cached
        return cached[2], cached[3], cached[4]
    raw = path.read_bytes()
    gz = None
    if compressible and len(raw) <= _STATIC_CACHE_MAX_BYTES:
        gz = gzip.compress(raw, 6)
        if len(gz) >= len(raw):
            gz = None  # already-compressed or tiny file: gzip would not pay
    if len(raw) <= _STATIC_CACHE_MAX_BYTES:
        # Drop the stale entry's bytes before re-adding the refreshed one.
        old = _STATIC_CACHE.pop(key, None)
        if old is not None:
            _STATIC_CACHE_TOTAL -= len(old[3]) + (len(old[4]) if old[4] else 0)
        entry = (stat.st_mtime_ns, stat.st_size, etag, raw, gz)
        _STATIC_CACHE[key] = entry
        _STATIC_CACHE_TOTAL += len(raw) + (len(gz) if gz else 0)
        # Evict oldest-first until both bounds are satisfied.
        while (_STATIC_CACHE_TOTAL > _STATIC_CACHE_TOTAL_BUDGET
               or len(_STATIC_CACHE) > _STATIC_CACHE_MAX_ENTRIES):
            oldest_key = next(iter(_STATIC_CACHE))
            if oldest_key == key and len(_STATIC_CACHE) == 1:
                break  # never evict the entry just inserted as the sole item
            old_entry = _STATIC_CACHE.pop(oldest_key)
            _STATIC_CACHE_TOTAL -= len(old_entry[3]) + (len(old_entry[4]) if old_entry[4] else 0)
    return etag, raw, gz

# Browser-tab title override (webui config key "site_title"). Kept as a pure
# module-level helper so the injection is unit-testable without an HTTP stack.
_TITLE_RE = re.compile(r"<title>.*?</title>", re.IGNORECASE | re.DOTALL)
_MAX_TITLE_CHARS = 100
_DEFAULT_TITLE = "BoarAi WebUI"


def _inject_title(content: str, title: Any) -> str:
    """Replace the <title> tag with a sanitized custom title (no-op when blank)."""
    cleaned = html.escape(str(title or "").strip()[:_MAX_TITLE_CHARS])
    if not cleaned or not _TITLE_RE.search(content):
        return content
    return _TITLE_RE.sub(f"<title>{cleaned}</title>", content, count=1)

class WebUIChannelAdapter(ExtensionBase):
    """WebUI adapter that uses EventBus for communication."""

    def __init__(self, config: Dict[str, Any] = None):
        super().__init__(config)
        # No host/port here on purpose: this adapter does not bind a socket.
        # It mounts "/" and "/static/**" onto the core aiohttp app, so the
        # listen address belongs to core.server.unified_server alone
        # (BOARAI_HOST / BOARAI_PORT). A second copy here would only look
        # configurable while changing nothing.
        self._start_time = None

    @property
    def manifest(self) -> ExtensionManifest:
        """Get extension manifest."""
        if self._manifest is not None:
            return self._manifest
        return ExtensionManifest(
            name="webui",
            version="1.0.0",
            extension_type="channel",
            description="WebUI channel adapter with HTTP interface",
            author="BoarAi Team",
            config_defaults={},
            provides=["web", "http"],
            permissions=["http_routes", "static_files"],
            pip_dependencies=["aiohttp>=3.8.0"]
        )

    async def initialize(self, api=None) -> None:
        """Initialize the WebUI adapter."""
        logger.info("WebUI adapter initializing...")
        self.set_status(ExtensionStatus.INITIALIZED)

    async def start(self) -> None:
        """Start the WebUI adapter."""
        logger.info("WebUI adapter starting...")

        # Record start time
        import time
        self._start_time = time.time()

        # Subscribe to system startup event
        await self.event_bus.subscribe(EventType.SYSTEM_STARTUP, self._on_system_startup)

        # Register HTTP routes via injected API (v2, hot-swappable).
        if self.api is not None:
            # Register index page to root path (no prefix)
            self.api.register_route(
                method="GET",
                path="/",
                handler=self._handle_index,
                description="Main index page",
                use_prefix=False
            )

            # Register static file routes
            self.api.register_route(
                method="GET",
                path="/static/{path:.*}",
                handler=self._handle_static,
                description="Static files (CSS, JS, assets)",
                use_prefix=False
            )
        else:
            # Fallback to legacy registration (non-v2 loader)
            self.register_http_route(
                method="GET",
                path="/",
                handler=self._handle_index,
                description="Main index page",
                use_prefix=False
            )
            self.register_http_route(
                method="GET",
                path="/static/{path:.*}",
                handler=self._handle_static,
                description="Static files (CSS, JS, assets)",
                use_prefix=False
            )

        self.set_status(ExtensionStatus.RUNNING)
        logger.info("WebUI adapter started")

    async def _on_system_startup(self, event: Event) -> None:
        """Handle system startup event."""
        logger.info(f"WebUI adapter received system startup: {event.payload}")

    async def _handle_index(self, request: web.Request) -> web.Response:
        """Handle index page request."""
        logger.info("Index page requested")

        # Serve the static HTML file
        index_file = _STATIC_DIR / "index.html"

        if not index_file.exists():
            logger.error(f"Index file not found: {index_file}")
            return web.Response(
                text="Index file not found",
                status=404
            )

        try:
            # V8: read off the event loop to avoid blocking high-concurrency requests
            content = await asyncio.to_thread(index_file.read_text, encoding='utf-8')
            # Config-driven browser-tab title (empty = keep the shipped default).
            content = _inject_title(content, self._config.get("site_title"))
            return web.Response(
                text=content,
                content_type='text/html',
                charset='utf-8',
                # Asset URLs carry no version query; the HTML itself must
                # always be revalidated so an updated tree is picked up.
                headers={'Cache-Control': 'no-cache'},
            )
        except Exception as e:
            logger.error(f"Error reading index file: {e}")
            return web.Response(
                text="Error loading page",
                status=500
            )

    async def _handle_static(self, request: web.Request) -> web.Response:
        """Handle static file requests."""
        # Try to get path from match_info (native router) or extract from URL (middleware)
        file_path = request.match_info.get('path', '')

        if not file_path:
            # Extract path from URL for middleware-based routing
            # URL format: /static/{path}
            path = request.path
            if path.startswith('/static/'):
                file_path = path[8:]  # Remove '/static/' prefix
            elif path.startswith('/static'):
                file_path = path[7:]  # Remove '/static' prefix

        if not file_path:
            return web.Response(status=404)

        # Build full file path
        full_path = _STATIC_DIR / file_path

        # Security check - prevent directory traversal
        # V7 fix: is_relative_to() is a true path containment check (catches
        # sibling-prefix dirs like static_evil that startswith() would miss).
        try:
            static_root = _STATIC_DIR.resolve()
            full_path = full_path.resolve()
            if not full_path.is_relative_to(static_root):
                logger.warning(f"Directory traversal attempt: {file_path}")
                return web.Response(status=403)
        except Exception:
            return web.Response(status=400)

        # Check if file exists
        if not full_path.exists() or not full_path.is_file():
            # Another extension's asset ("/static/<ext_id>/...") can land on
            # this catch-all when it was registered before that extension's
            # own static route (aiohttp matches in registration order).
            alt = self._resolve_extension_asset(file_path)
            if alt is None:
                return web.Response(status=404)
            full_path = alt

        # Determine content type
        content_type = self._get_content_type(full_path)
        # No version query on any asset URL, so nothing here may be cached
        # without revalidation (a stale JS/CSS copy would survive an update).
        # The ETag makes that revalidation cheap: unchanged assets answer 304
        # with an empty body instead of a full re-transfer.
        headers = {'Cache-Control': 'no-cache'}

        try:
            compressible = content_type in _COMPRESSIBLE_TYPES
            etag, raw, gz = await asyncio.to_thread(
                _load_static_asset, full_path, compressible
            )
            headers['ETag'] = etag
            inm = request.headers.get('If-None-Match', '')
            if inm and (etag in [t.strip().lstrip('W/') for t in inm.split(',')]):
                return web.Response(status=304, headers=headers)
            accept_enc = request.headers.get('Accept-Encoding', '')
            if gz is not None and 'gzip' in accept_enc:
                headers['Content-Encoding'] = 'gzip'
                headers['Vary'] = 'Accept-Encoding'
                return web.Response(
                    body=gz, content_type=content_type, headers=headers
                )
            if content_type.startswith('text/') or content_type in [
                'application/javascript', 'application/json', 'image/svg+xml'
            ]:
                return web.Response(
                    body=raw,
                    content_type=content_type,
                    charset='utf-8',
                    headers=headers,
                )
            return web.Response(
                body=raw, content_type=content_type, headers=headers
            )
        except Exception as e:
            logger.error(f"Error serving static file {file_path}: {e}")
            return web.Response(status=500)

    @staticmethod
    def _resolve_extension_asset(file_path: str) -> Optional[Path]:
        """Resolve ``<ext_id>/<rel>`` to that extension's own static dir."""
        ext_id, sep, rel = file_path.partition("/")
        if not sep or not rel:
            return None
        try:
            from boarai.core.extension.manager import get_extension_manager

            ext_dir, _src = get_extension_manager()._locate_discovered(ext_id)
        except Exception as e:  # noqa: BLE001 — degrade to 404, but say why
            logger.debug(f"Extension asset lookup failed for {ext_id!r}: {e}")
            return None
        if ext_dir is None:
            return None
        try:
            root = (Path(ext_dir) / "static").resolve()
            target = (root / rel).resolve()
            if not target.is_relative_to(root):
                logger.warning(f"Directory traversal attempt: {file_path}")
                return None
        except Exception:  # noqa: BLE001 — bad path shapes degrade to 404
            return None
        return target if target.is_file() else None

    def _get_content_type(self, file_path: Path) -> str:
        """Get content type based on file extension."""
        ext = file_path.suffix.lower()
        content_types = {
            '.html': 'text/html',
            '.css': 'text/css',
            '.js': 'application/javascript',
            '.json': 'application/json',
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.gif': 'image/gif',
            '.svg': 'image/svg+xml',
            '.ico': 'image/x-icon',
            '.woff': 'font/woff',
            '.woff2': 'font/woff2',
            '.ttf': 'font/ttf',
            '.eot': 'application/vnd.ms-fontobject',
        }
        return content_types.get(ext, 'application/octet-stream')

    async def stop(self) -> None:
        """Stop the WebUI adapter."""
        logger.info("WebUI adapter stopping...")

        # Unsubscribe from events
        await self.event_bus.unsubscribe(EventType.SYSTEM_STARTUP, self._on_system_startup)

        # Unregister all HTTP routes (v2 API-first, legacy fallback)
        if self.api is not None:
            try:
                self.api.unregister_route("GET", "/", use_prefix=False)
                self.api.unregister_route("GET", "/static/{path:.*}", use_prefix=False)
            except Exception as e:
                logger.debug(f"WebUI route unregister: {e}")
        else:
            self.unregister_all_http_routes()

        self.set_status(ExtensionStatus.STOPPED)
        logger.info("WebUI adapter stopped")

    async def cleanup(self) -> None:
        """Cleanup WebUI adapter resources."""
        if self.status == ExtensionStatus.RUNNING:
            await self.stop()
        self.set_status(ExtensionStatus.DISCOVERED)
        logger.info("WebUI adapter cleaned up")

# Note: Extension lifecycle is managed by ExtensionLoader/ExtensionManager.
# The loader creates instances, sets event_bus, and calls initialize().
# The manager calls start()/stop() via enable_extension()/disable_extension().
# No auto-registration needed here.
