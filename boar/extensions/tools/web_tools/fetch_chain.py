"""Single-shot anti-bot fetch for ``web_fetch`` (v3, 2026-12-09).

Direct request, optional local rendering for JS, then Jina Reader (opt-in via
``BOARAI_ALLOW_WEB_READER_RELAY=1``) is the final fallback for JS/PDF, and its
output passes the same gate. Content under THIN_CHARS is a fallback stub: the
fetch fails with the stub as evidence, never as cached content (JSON exempt).
"""

import asyncio
import html
import ipaddress
import logging
import os
import random
import re
import socket
from typing import Dict, List, NamedTuple, Optional, Tuple
from urllib.parse import urljoin, urlparse

import aiohttp
from aiohttp.abc import AbstractResolver

logger = logging.getLogger(__name__)

# --- Constants -------------------------------------------------------------
FETCH_TIMEOUT = 20.0
CONNECT_TIMEOUT = 4.0      # fail fast on blackholed/unreachable targets
READER_TIMEOUT = 35.0      # relay renders server-side; more headroom
READER_CONNECT_TIMEOUT = 5.0
DNS_TIMEOUT = 5.0
MAX_RESPONSE_BYTES = 10 * 1024 * 1024
MAX_REDIRECTS = 5
BLOCK_STATUSES = frozenset({401, 403, 429, 503})
THIN_CHARS = 250           # with less extracted text, content is a stub
FALLBACK_TEXT_CAP = 600    # below this, fallback wording means interstitial

# JS/cookie fallback wording; only consulted under FALLBACK_TEXT_CAP so long
# tutorial pages never trip it.
_FALLBACK_RE = re.compile(
    r"(?:enable|turn on|activate|allow)\s+(?:javascript|js|cookies?)"
    r"|(?:turn|switch|flip)\s+(?:javascript|js|cookies?)\s+(?:back\s+)?on"
    r"|(?:requires?|needs?|must have)\s+(?:javascript|js|cookies?)"
    r"|(?:javascript|js)\s+(?:is\s+)?(?:required|disabled)"
    r"|(?:just a moment|checking your browser)", re.I)

# Reader relay endpoint (override via env for proxied/self-hosted relays).
READER_PREFIX = os.environ.get("BOARAI_WEB_READER", "https://r.jina.ai/")

# Outbound proxy: BOARAI_WEB_PROXY first, else standard *_PROXY env vars
# (honored via trust_env=True). With a proxy active the proxy resolves
# hostnames, so local DNS validation relaxes to "block non-public IP literals".
WEB_PROXY = os.environ.get("BOARAI_WEB_PROXY", "").strip() or None
PROXY_ACTIVE = WEB_PROXY is not None or any(
    os.environ.get(n, "").strip()
    for n in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy",
              "ALL_PROXY", "all_proxy"))

_USER_AGENTS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
]


# --- SSRF guard: public targets only, every redirect hop revalidated -------
class UnsafeFetchTarget(ValueError):
    """Raised when a URL resolves to a non-public or invalid destination."""


async def _public_addresses(
    host: str, port: int, *, allow_proxy_dns: bool = False,
) -> List[Dict[str, object]]:
    """Resolve a host once and return only globally routable addresses."""
    loop = asyncio.get_running_loop()
    literal: Optional[ipaddress.IPv4Address | ipaddress.IPv6Address]
    try:
        literal = ipaddress.ip_address(host.split("%", 1)[0])
    except ValueError:
        literal = None
    if literal is not None:
        # IP literals are never excused — a literal IS the target.
        if not literal.is_global:
            raise UnsafeFetchTarget(
                f"Non-public network targets are blocked: {host}")
        raw = [(literal.compressed,
                socket.AF_INET6 if literal.version == 6 else socket.AF_INET)]
    else:
        try:
            infos = await asyncio.wait_for(
                loop.getaddrinfo(host, port, family=socket.AF_UNSPEC,
                                 type=socket.SOCK_STREAM),
                timeout=DNS_TIMEOUT)
        except (OSError, asyncio.TimeoutError) as exc:
            if allow_proxy_dns:
                logger.debug("Local DNS failed for %s; deferring to proxy", host)
                return []
            raise UnsafeFetchTarget(
                f"Could not resolve public host: {host}") from exc
        raw = [(item[4][0], item[0]) for item in infos]

    addresses: Dict[tuple[str, int], None] = {}
    for address, family in raw:
        try:
            parsed = ipaddress.ip_address(str(address).split("%", 1)[0])
        except ValueError as exc:
            raise UnsafeFetchTarget(
                f"Invalid resolved address for host: {host}") from exc
        if not parsed.is_global:
            logger.debug("Filtered non-public DNS answer %s for %s",
                         address, host)
            continue
        addresses[(parsed.compressed, family)] = None
    if not addresses:
        if allow_proxy_dns:
            logger.debug("No public local answer for %s; deferring to proxy", host)
            return []
        raise UnsafeFetchTarget(f"Host has no public address: {host}")
    return [{"hostname": host, "host": address, "port": port, "family": family,
             "proto": 0, "flags": 0} for (address, family) in addresses]


async def validate_fetch_url(url: str) -> List[Dict[str, object]]:
    """Validate an HTTP URL and resolve it to pinned public addresses."""
    parsed = urlparse(str(url))
    if parsed.scheme.lower() not in ("http", "https") or not parsed.hostname:
        raise UnsafeFetchTarget("Only absolute http(s) URLs are allowed")
    if parsed.username is not None or parsed.password is not None:
        raise UnsafeFetchTarget("URLs containing user credentials are blocked")
    try:
        port = parsed.port
    except ValueError as exc:
        raise UnsafeFetchTarget("Invalid URL port") from exc
    if port is None:
        port = 443 if parsed.scheme.lower() == "https" else 80
    if not 1 <= port <= 65535:
        raise UnsafeFetchTarget("URL port must be between 1 and 65535")
    return await _public_addresses(
        parsed.hostname, port, allow_proxy_dns=PROXY_ACTIVE)


class _PublicResolver(AbstractResolver):
    """Resolver that validates and returns the exact addresses it resolved."""

    async def resolve(self, host, port=0, family=socket.AF_INET):
        return await _public_addresses(host, port)

    async def close(self):
        return None


# --- HTTP helpers ----------------------------------------------------------
async def _request(
    session: aiohttp.ClientSession, url: str, *,
    headers: Dict[str, str], timeout: float,
    max_redirects: int = MAX_REDIRECTS,
    connect_timeout: Optional[float] = None,
) -> Tuple[Optional[int], str, Optional[str], str]:
    """GET with manual redirect following (each hop revalidated)."""
    current = url
    for _ in range(max_redirects + 1):
        try:
            await validate_fetch_url(current)
            async with session.get(
                current, headers=headers,
                timeout=aiohttp.ClientTimeout(
                    total=timeout, connect=connect_timeout),
                allow_redirects=False, proxy=WEB_PROXY,
            ) as resp:
                content_type = resp.headers.get("Content-Type", "")
                if resp.status in (301, 302, 303, 307, 308):
                    location = resp.headers.get("Location")
                    if not location:
                        return resp.status, content_type, None, current
                    current = urljoin(str(resp.url), location)
                    continue
                body = await resp.content.read(MAX_RESPONSE_BYTES + 1)
                if len(body) > MAX_RESPONSE_BYTES:
                    logger.warning("Response exceeded %s bytes for %s",
                                   MAX_RESPONSE_BYTES, current)
                    return resp.status, content_type, None, current
                charset = re.search(r"charset=([\w-]+)", content_type)
                try:
                    text = body.decode(charset.group(1), errors="replace") \
                        if charset else body.decode("utf-8", errors="replace")
                except LookupError:
                    text = body.decode("utf-8", errors="replace")
                return resp.status, content_type, text, current
        except UnsafeFetchTarget:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            logger.debug("Request failed for %s: %s", current, exc)
            return None, "", None, current
    return None, "", None, current


# --- HTML extraction (regex tag stripping — preview quality is enough) -----
_DROP_RE = re.compile(
    r"<(?P<t>script|style|noscript|svg|head|nav|header|footer|aside|iframe"
    r"|form|button|select|textarea)\b[^>]*>.*?</(?P=t)\s*>", re.I | re.S)
_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.I | re.S)
_TAG_RE = re.compile(r"<[^>]+>")


def _extract_page(html_text: str) -> Tuple[str, str]:
    """Return (title, cleaned body text)."""
    match = _TITLE_RE.search(html_text)
    title = html.unescape(match.group(1)).strip() if match else ""
    text = _DROP_RE.sub(" ", html_text)
    text = html.unescape(_TAG_RE.sub(" ", text))
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return title, text.strip()


# --- Verdict ---------------------------------------------------------------
class TierResult(NamedTuple):
    """Outcome of one fetch attempt."""
    ok: bool
    title: Optional[str] = None
    text: Optional[str] = None
    error: Optional[Dict[str, str]] = None
    terminal: bool = False  # deterministic 404/410: never worth a relay hop


def _fail(reason: str, message: str, terminal: bool = False,
          **extra: str) -> TierResult:
    """Failed verdict; ``extra`` rides on the error dict (e.g. content)."""
    return TierResult(False, error={"error": message, "reason": reason, **extra},
                      terminal=terminal)


def _evaluate_response(url: str, status: Optional[int], content_type: str,
                       body: Optional[str]) -> TierResult:
    """Verdict for one HTTP response: transport/status checks + quality gate."""
    if status is None:
        return _fail("transport",
                     f"Failed to fetch {url} (network error or timeout)")
    if status in BLOCK_STATUSES:
        return _fail("blocked",
                     f"Failed to fetch {url}: HTTP {status} (anti-bot block)")
    if status != 200:
        return _fail("status", f"Failed to fetch {url}: HTTP {status}",
                     terminal=status in (404, 410))
    ctype = (content_type or "").lower()
    if "pdf" in ctype:
        return _fail("pdf", f"{url} is a PDF; only the reader relay can render it")
    if body is None:
        return _fail("too_large",
                     f"Response body exceeds the 10 MiB fetch limit for {url}")
    if not body:
        return _fail("empty", f"Empty body from {url}")
    if "\x00" in body[:4096]:
        return _fail("binary",
                     f"{url} appears to be a binary file; cannot extract text")
    if "html" in ctype:
        title, text = _extract_page(body)
    else:
        title, text = None, body.strip()
    if not text:
        return _fail("empty", f"Empty content from {url}")
    if "json" not in ctype:
        # Thin gate for everything except JSON (small API payloads are
        # legitimate content) — HTML, text/plain, XML stubs all land here.
        if len(text) < THIN_CHARS:
            return _fail("thin_or_interstitial",
                         f"{url} returned a fallback/interstitial stub "
                         f"({len(text)} chars)", content=text)
        if len(text) < FALLBACK_TEXT_CAP and _FALLBACK_RE.search(text):
            return _fail("javascript_required",
                         f"{url} served a JS/cookie fallback page "
                         f"({len(text)} chars)", content=text)
    return TierResult(True, title=title, text=text)


# --- Fetch: direct attempt, then reader relay fallback ---------------------
def _fetch_headers() -> Dict[str, str]:
    return {
        "User-Agent": random.choice(_USER_AGENTS),
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }


async def _fetch_direct(url: str) -> TierResult:
    """Tier direct: one aiohttp GET — no retry, no warm-up."""
    connector = aiohttp.TCPConnector(
        resolver=_PublicResolver(), use_dns_cache=False)
    async with aiohttp.ClientSession(
            connector=connector, trust_env=True) as session:
        try:
            status, content_type, body, final_url = await _request(
                session, url, headers=_fetch_headers(), timeout=FETCH_TIMEOUT,
                connect_timeout=CONNECT_TIMEOUT, max_redirects=MAX_REDIRECTS)
        except UnsafeFetchTarget as exc:
            return TierResult(False, terminal=True, error={
                "error": str(exc), "reason": "blocked_target",
                "blocked": "true"})
        result = _evaluate_response(url, status, content_type, body)
        if result.ok:
            result = result._replace(title=result.title or final_url or url)
        return result


def _parse_reader(body: str) -> Tuple[str, str]:
    """Split Jina Reader output into (title, markdown body)."""
    match = re.search(r"(?mi)^Title:\s*(.+)$", body)
    title = match.group(1).strip() if match else ""
    idx = body.find("Markdown Content:")
    text = body[idx + len("Markdown Content:"):] if idx >= 0 else body
    return title, text.strip()


async def _tier_reader(url: str) -> TierResult:
    """Fallback: key-free Jina Reader relay (server-side render, ~20 RPM)."""
    if os.getenv("BOARAI_ALLOW_WEB_READER_RELAY", "").strip() != "1":
        return _fail("relay_disabled",
                     "reader relay disabled; set BOARAI_ALLOW_WEB_READER_RELAY=1 "
                     "to share URLs with the relay")
    prefix = READER_PREFIX if READER_PREFIX.endswith("/") else READER_PREFIX + "/"
    headers = {
        "User-Agent": random.choice(_USER_AGENTS),
        "Accept": "text/plain,text/markdown;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    connector = aiohttp.TCPConnector(
        resolver=_PublicResolver(), use_dns_cache=False)
    try:
        async with aiohttp.ClientSession(
                connector=connector, trust_env=True) as session:
            status, _, body, _ = await _request(
                session, prefix + url, headers=headers,
                timeout=READER_TIMEOUT, connect_timeout=READER_CONNECT_TIMEOUT,
                max_redirects=2)
    except UnsafeFetchTarget as exc:
        return TierResult(False, terminal=True, error={
            "error": str(exc), "reason": "blocked_target",
            "blocked": "true"})
    if status is None:
        return _fail("relay_unreachable",
                     f"Reader relay unreachable for {url}")
    if status == 429:
        return _fail("relay_rate_limited",
                     f"Reader relay rate-limited (key-free ~20 RPM) for {url}")
    if status != 200 or not body:
        if status == 200 and body is None:
            return _fail("too_large",
                         f"Reader response exceeds the 10 MiB limit for {url}")
        return _fail("relay_error",
                     f"Reader relay failed for {url}: HTTP {status}")
    title, text = _parse_reader(body)
    if not text:
        return _fail("relay_empty",
                     f"Reader relay returned no content for {url}")
    # Relay output goes through the same quality gate: the relay's own
    # failure text must never become page content.
    verdict = _evaluate_response(url, 200, "text/markdown", text)
    if not verdict.ok:
        return verdict
    return TierResult(True, title=title or url, text=text)


async def fetch_url_chain(url: str, browser_api=None) -> Tuple[
        Optional[str], Optional[str], Optional[Dict[str, str]], str]:
    """Run the fetch: direct attempt, optional browser, then reader relay.

    Returns ``(title, text, error, tier)``; tier is direct/browser/reader/none.
    """
    try:
        await validate_fetch_url(url)
    except UnsafeFetchTarget as exc:
        return None, None, {"error": str(exc), "reason": "blocked_target"}, "none"
    direct = await _fetch_direct(url)
    if direct.ok:
        return direct.title, direct.text, None, "direct"
    err = direct.error or {"error": "unknown"}
    if direct.terminal or err.get("blocked") == "true":
        return None, None, err, "none"
    if browser_api and err.get("reason") in ("thin_or_interstitial", "javascript_required", "empty"):
        try:
            status = await browser_api.call_service("browser_runtime", "status")
            if status["enabled"] and status["render"]:
                rendered = await browser_api.call_service(
                    "browser_runtime", "fetch", {"url": url}, timeout=45)
                if rendered.get("ok"):
                    clean = _evaluate_response(url, 200, "text/plain", rendered["text"])
                    if clean.ok:
                        return rendered.get("title"), clean.text, None, "browser"
        except Exception as exc:
            logger.debug("Browser unavailable: %s", type(exc).__name__)
    relay = await _tier_reader(url)
    if relay.ok:
        return relay.title, relay.text, None, "reader"
    relay_err = relay.error or {"error": "unknown"}
    if relay_err.get("blocked") == "true":
        return None, None, relay_err, "none"
    out = dict(err)
    out["error"] += "; reader relay: " + relay_err.get("error", "unknown")
    return None, None, out, "none"
