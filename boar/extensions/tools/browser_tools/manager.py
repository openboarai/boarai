"""One lazy Playwright instance. No Playwright imports at extension load."""
import asyncio
import hashlib
import json
import os
import secrets
import tempfile
import time
from contextlib import suppress
from dataclasses import dataclass, field

from .network import PublicProxy, check_url


def settings(raw):
    def number(key, default, low, high):
        value = raw.get(key)
        return max(low, min(value, high)) if type(value) is int else default

    source = raw.get("source")
    return dict(enabled=raw.get("enabled") is True,
                interactive=raw.get("interactive", True) is True,
                render=raw.get("render") is not False,
                persistent=raw.get("persistent") is True,
                headless=raw.get("headless") is not False,
                source=source if source in ("chrome", "msedge") else "chromium",
                limit=number("limit", 3, 1, 8), idle=number("idle", 300, 30, 3600),
                timeout=number("timeout", 30, 5, 60))


@dataclass
class Session:
    context: object
    page: object
    state: object
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    touched: float = field(default_factory=time.monotonic)
    refs: dict = field(default_factory=dict)

    async def clear_refs(self):
        refs, self.refs = self.refs, {}
        await asyncio.gather(*(ref.dispose() for ref in refs.values()), return_exceptions=True)

    async def close(self):
        try:
            if self.state and self.context.browser.is_connected():
                state = await self.context.storage_state()
                self.state.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                with tempfile.NamedTemporaryFile(mode="w", dir=self.state.parent,
                                                 delete=False) as tmp:
                    json.dump(state, tmp)
                os.replace(tmp.name, self.state)
        finally:
            await self.context.close()


async def snapshot(session):
    page = session.page
    await session.clear_refs()
    locator = page.locator(
        'a[href],button,input:not([type=hidden]),textarea,select,[role=button],[contenteditable=true]'
    )
    elements = []
    for index in range(min(await locator.count(), 100)):
        node = await locator.nth(index).element_handle(timeout=1000)
        if not await node.is_visible():
            await node.dispose()
            continue
        label = await node.evaluate("""e => [e.tagName, e.type || '',
            (e.getAttribute('aria-label') || e.innerText || e.placeholder ||
             e.title || e.name || '').slice(0,150)].join(' ')""")
        ref = f"e{len(elements)+1}"
        elements.append({"ref": ref, "label": label})
        session.refs[ref] = node
    return {"title": await page.title(), "elements": elements,
            "text": await page.evaluate("document.body.innerText.slice(0,12000)")}


async def operation(session, method, args):
    page = session.page
    if method == "tabs":
        pages = session.context.pages
        if "index" in args:
            index = args["index"]
            if type(index) is not int or not 0 <= index < len(pages):
                raise ValueError("Invalid tab")
            session.page = pages[index]
            await session.clear_refs()
        return {"tabs": [await item.title() for item in pages],
                "active": pages.index(session.page) if session.page in pages else None}
    if method in ("navigate", "fetch") or (method in ("screenshot", "pdf") and args.get("url")):
        url = args["url"]
        check_url(url)
        await session.clear_refs()
        response = await page.goto(url, wait_until="domcontentloaded")
        if response and response.status >= 400:
            raise ValueError(f"HTTP {response.status}")
    if method == "fetch":
        with suppress(asyncio.TimeoutError):
            await asyncio.wait_for(page.wait_for_function(
                "document.body && document.body.innerText.trim().length >= 250",
                timeout=0), 4)
        return {"title": await page.title(),
                "text": await page.evaluate("document.body.innerText.slice(0,100000)")}
    if method == "snapshot":
        return await snapshot(session)
    if method in ("click", "fill"):
        node = session.refs.get(args["ref"])
        if not node:
            raise ValueError("Refresh snapshot first")
        if method == "click":
            await node.click()
        else:
            await node.fill(args["text"])
        await session.clear_refs()
    elif method == "press":
        await page.keyboard.press(args["key"])
    elif method == "scroll":
        await page.mouse.wheel(0, max(-5000, min(5000, int(args["delta"]))))
    elif method == "wait":
        await page.get_by_text(args["text"]).first.wait_for()
    elif method == "extract":
        return {"text": (await page.locator(args["selector"]).first.inner_text())[:50000]}
    elif method == "screenshot":
        full = args.get("full_page") is True
        if full and await page.evaluate("document.body.scrollWidth * document.body.scrollHeight > 16000000"):
            raise ValueError("Page too large")
        return {"bytes": await page.screenshot(full_page=full, timeout=10000)}
    elif method == "pdf":
        return {"bytes": await page.pdf(page_ranges="1-20")}
    return {"title": await page.title(), "origin": await page.evaluate("location.origin")}


class Manager:
    def __init__(self, root, raw):
        self.root = root
        self.cfg = settings(raw)
        self.proxy = PublicProxy()
        self.lock = asyncio.Lock()
        self.sessions = {}
        self.driver = self.browser = None
        self.running = False
        self.last = time.monotonic()

    async def launch(self):
        if self.browser and self.browser.is_connected():
            return
        await self.shutdown()
        from playwright.async_api import async_playwright
        try:
            self.driver = await async_playwright().start()
            source = self.cfg["source"]
            self.browser = await self.driver.chromium.launch(
                channel=None if source == "chromium" else source,
                headless=self.cfg["headless"],
                chromium_sandbox=os.environ.get("BOARAI_BROWSER_DISABLE_SANDBOX") != "1",
                proxy=await self.proxy.start(), timeout=20000,
                args=["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                      "--disable-background-networking"])
            self.last = time.monotonic()
        except BaseException:
            await self.shutdown()
            raise

    async def shutdown(self):
        for session in list(self.sessions.values()):
            with suppress(Exception):
                await session.close()
        self.sessions.clear()
        if self.browser:
            with suppress(Exception):
                await self.browser.close()
        if self.driver:
            with suppress(Exception):
                await self.driver.stop()
        self.driver = self.browser = None
        await self.proxy.close()

    async def reset(self, raw=None, *, clear=False):
        async with self.lock:
            if raw is not None:
                updated = settings(raw)
                restart = any(updated[k] != self.cfg[k] for k in
                              ("enabled", "headless", "source", "persistent"))
                if not restart and not clear:
                    self.cfg = updated
                    for session in self.sessions.values():
                        session.context.set_default_timeout(updated["timeout"] * 1000)
                    return
            await self.shutdown()
            if raw is not None:
                self.cfg = updated
            if clear:
                folder = self.root / "profiles"
                if folder.resolve() != self.root.resolve() / "profiles":
                    raise ValueError("Invalid profile directory")
                for path in folder.glob("*.json"):
                    if len(path.stem) == 64 and all(c in "0123456789abcdef" for c in path.stem):
                        path.unlink()

    async def release_owner(self, owner):
        async with self.lock:
            for key in list(self.sessions):
                if key[0] == owner:
                    with suppress(Exception):
                        await self.sessions.pop(key).close()

    async def reap(self):
        while True:
            await asyncio.sleep(10)
            async with self.lock:
                expiry = time.monotonic() - self.cfg["idle"]
                for key, session in list(self.sessions.items()):
                    if not session.lock.locked() and session.touched < expiry:
                        with suppress(Exception):
                            await self.sessions.pop(key).close()
                if not self.sessions and self.last < expiry and self.browser:
                    await self.shutdown()

    async def test(self):
        async with self.lock:
            await self.launch()
            page = None
            try:
                page = await self.browser.new_page()
                await page.set_content("<title>BoarAI</title><button>OK</button>")
                await page.get_by_role("button").click(timeout=3000)
                return self.browser.version
            finally:
                if page:
                    with suppress(Exception):
                        await page.close()
                if not self.sessions:
                    await self.shutdown()

    async def create(self, key, persistent):
        if len(self.sessions) >= self.cfg["limit"]:
            raise ValueError("Session limit reached")
        state = None
        if persistent:
            if not self.cfg["persistent"] or not self.root:
                raise ValueError("Persistent profiles disabled")
            digest = hashlib.sha256(json.dumps(key).encode()).hexdigest()
            state = self.root / "profiles" / (digest + ".json")
            if state.resolve() != self.root.resolve() / "profiles" / state.name:
                raise ValueError("Profile path must stay inside the browser data directory")
        await self.launch()
        context = await self.browser.new_context(
            accept_downloads=False, service_workers="block",
            viewport={"width": 1440, "height": 900},
            storage_state=state if state and state.is_file() else None)
        try:
            context.set_default_timeout(self.cfg["timeout"] * 1000)
            async def guard(route):
                try:
                    check_url(route.request.url)
                except ValueError:
                    return await route.abort()
                return await route.continue_()
            await context.route("**/*", guard)
            async def block_socket(ws):
                await ws.close()
            await context.route_web_socket("**/*", block_socket)
            page = await context.new_page()
            def cap(p):
                if len(context.pages) > 8:
                    asyncio.create_task(p.close())
            context.on("page", cap)
            self.sessions[key] = Session(context, page, state)
        except BaseException:
            await context.close()
            raise

    async def call(self, caller, method, args):
        if not caller or not isinstance(args, dict):
            raise ValueError("Extension identity and parameters required")
        sid = args.get("session_id")
        temporary = sid is None and method in ("fetch", "screenshot", "pdf")
        if temporary or (sid is None and method == "session_create"):
            sid = secrets.token_hex(16)
        if method in ("navigate", "fetch") or (temporary and method in ("screenshot", "pdf")):
            check_url(args["url"])
        if not isinstance(sid, str) or not 0 < len(sid) <= 256:
            raise ValueError("Invalid session_id")
        key = (caller, sid)
        async with self.lock:
            if not self.running or not self.cfg["enabled"]:
                raise ValueError("Browser disabled")
            if caller == "browser_tools" and not self.cfg["interactive"]:
                raise ValueError("Chat browser tools disabled")
            if caller == "web_tools" and not self.cfg["render"]:
                raise ValueError("Rendering disabled")
            if self.browser and not self.browser.is_connected():
                await self.shutdown()
            created = key not in self.sessions
            if created:
                if method == "session_close":
                    return {"closed": True}
                if not temporary and method not in ("session_create", "navigate"):
                    raise ValueError("Session expired. Open a page first")
                await self.create(key, not temporary and args.get("persistent") is True)
            session = self.sessions[key]
            if session.lock.locked():
                raise ValueError("Session busy")
            if method == "session_close":
                await self.sessions.pop(key).close()
                return {"closed": True}
            if method == "session_create":
                return {"session_id": sid}
            await session.lock.acquire()
        try:
            return await asyncio.wait_for(operation(session, method, args), self.cfg["timeout"] + 1)
        except BaseException:
            # A failed first navigation must not occupy a slot until expiry.
            temporary = temporary or created
            raise
        finally:
            session.touched = self.last = time.monotonic()
            session.lock.release()
            if temporary:
                async with self.lock:
                    if self.sessions.get(key) is session:
                        del self.sessions[key]
                        await session.close()
