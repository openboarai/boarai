"""Optional Playwright installation and shared browser service."""
import asyncio
import importlib
import logging
import os
import platform
import sys
from importlib.metadata import PackageNotFoundError, version

from boar.extensions.tools.browser_tools.manager import Manager

logger = logging.getLogger(__name__)

METHODS = ("fetch", "session_create", "session_close", "navigate", "snapshot",
           "click", "fill", "press", "scroll", "wait", "extract", "tabs",
           "screenshot", "pdf")


def package_version():
    try:
        return version("playwright")
    except PackageNotFoundError:
        return ""


def diagnostic(exc):
    if isinstance(exc, asyncio.TimeoutError):
        return "Browser timeout"
    if isinstance(exc, ImportError):
        return "Install Playwright in Settings / General"
    if isinstance(exc, (ValueError, KeyError, TypeError)):
        return str(exc)[:120]
    detail = str(exc)
    lower = detail.lower()
    if "missing dependencies" in lower or "host system is missing" in lower or "error while loading shared libraries" in lower or "libatomic.so" in lower:
        return "浏览器缺少 Linux 系统依赖。请安装 libatomic1 和 Playwright Chromium 系统依赖。"
    if "running as root without --no-sandbox" in lower:
        return "Chromium 沙箱不能以 root 身份启动。请使用非 root 用户和支持沙箱的容器配置。"
    if "no usable sandbox" in lower or "failed to move to new namespace" in lower or "failed to launch the browser process" in lower and "sandbox" in lower:
        return "Chromium 沙箱启动失败。请检查 Docker 的用户命名空间和 seccomp 配置。"
    if "Executable doesn't exist" in detail or "not found at" in detail:
        return "Browser missing. Install Chromium or check Chrome / Edge."
    if "DISPLAY" in detail or "XServer" in detail:
        return "No display. Use headless mode."
    return "Browser operation failed. Check network, permissions, sandbox and system dependencies."


class BrowserRuntimeMixin:
    @property
    def manifest(self):
        return self._manifest

    async def initialize(self, api):
        root = api.data_dir()
        # Reuse existing authenticated profiles without copying secrets.
        if root and (root.parent / "browser_runtime" / "profiles").is_dir():
            root = root.parent / "browser_runtime"
        self.manager = Manager(root, api.get_config())
        self.job = self.reaper = None
        self.stage = "idleState"
        self.detail = ""
        self.build = ""
        for action in ("status", "install", "test", "clear"):
            api.register_settings_action(action, getattr(self, action + "_action"), timeout=60)

    def service_handler(self, method):
        async def invoke(params):
            try:
                args = params if params is not None else {}
                result = await self.manager.call(self.api.service_caller, method, args)
                return {"ok": True, **result}
            except Exception as exc:
                return {"ok": False, "error": diagnostic(exc)}
        return invoke

    async def info(self, _):
        m = self.manager
        return {"enabled": m.running and m.cfg["enabled"],
                "interactive": m.cfg["interactive"],
                "render": m.cfg["render"], "persistent": m.cfg["persistent"],
                "active": len(m.sessions), "source": m.cfg["source"],
                "running": bool(m.browser and m.browser.is_connected())}

    async def notify(self):
        await self.api.publish("browser_runtime.changed", await self.info(None))

    async def owner_stopped(self, event):
        if event.source in ("extension_manager", "extension_loader"):
            await self.manager.release_owner(event.payload.get("extension"))

    async def start(self):
        for event in ("extension.disabled", "extension.unloaded"):
            await self.api.subscribe(event, self.owner_stopped)
        self.manager.running = True
        self.api.register_service({"status": self.info, **{
            method: self.service_handler(method) for method in METHODS}})
        self.reaper = asyncio.create_task(self.manager.reap())
        await self.notify()

    async def stop(self):
        if not self.manager.running:
            return
        self.manager.running = False
        self.api.unregister_service()
        for event in ("extension.disabled", "extension.unloaded"):
            await self.api.unsubscribe(event, self.owner_stopped)
        for task in (self.reaper, self.job):
            if task:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        await self.manager.reset()
        await self.notify()

    async def cleanup(self):
        await self.stop()

    async def on_config_changed(self, config):
        await super().on_config_changed(config)
        previous = self.manager.cfg
        await self.manager.reset(config)
        current = self.manager.cfg
        if any(previous[k] != current[k] for k in ("source", "headless", "enabled")):
            self.build = ""
            if self.manager.running and not self.busy:
                self.stage, self.detail = "idleState", ""
        if previous["interactive"] and not current["interactive"]:
            await self.manager.release_owner("browser_tools")
        if any(previous[k] != current[k] for k in ("enabled", "interactive")):
            await self.notify()

    @property
    def busy(self):
        return bool(self.job and not self.job.done())

    async def status_action(self, _):
        if not self.manager.running:
            return {"ok": False, "message": "Enable browser_tools in Extensions"}
        data = await self.info(None)
        data.update(platform=f"{platform.system()} {platform.machine()}",
                    package=package_version(), browser=self.build, busy=self.busy,
                    stage=self.stage, detail=self.detail)
        return {"ok": True, "view": {"type": "kv", "data": data}}

    async def test_action(self, ctx):
        if self.manager.running and not self.busy:
            self.job = asyncio.create_task(self.prepare(False))
            self.stage = "testing"
        return await self.status_action(ctx)

    async def clear_action(self, ctx):
        if self.busy or not self.manager.running:
            return {"ok": False, "message": "Browser busy"}
        await self.manager.reset(clear=True)
        self.stage, self.detail = "cleared", ""
        return await self.status_action(ctx)

    async def install_action(self, ctx):
        if self.manager.running and not self.busy:
            self.stage = "installing"
            self.job = asyncio.create_task(self.prepare(True))
        return await self.status_action(ctx)

    async def prepare(self, install):
        self.detail = self.build = ""
        source = self.manager.cfg["source"]
        try:
            if install:
                await self.api.install_optional_dependencies(["playwright>=1.58,<2"])
                importlib.invalidate_caches()
                if not package_version():
                    raise ValueError("Restart BoarAI after pip installation, then retry.")
                if source == "chromium":
                    self.stage = "downloading"
                    opts = {"creationflags": 0x08000000} if os.name == "nt" else {}
                    proc = await asyncio.create_subprocess_exec(
                        sys.executable, "-m", "playwright", "install", "chromium",
                        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
                        **opts)
                    try:
                        code = await asyncio.wait_for(proc.wait(), 600)
                    finally:
                        if proc.returncode is None:
                            proc.kill()
                            await proc.wait()
                    if code:
                        raise ValueError("Chromium download failed. Check network and disk space.")
            if source != self.manager.cfg["source"]:
                raise ValueError("Browser source changed. Retry the test.")
            self.stage = "testing"
            self.build = await self.manager.test()
            self.stage = "ready"
        except Exception as exc:
            self.stage = "failed"
            logger.error("Browser environment preparation failed (%s): %s", type(exc).__name__, diagnostic(exc))
            if "pip_auto_install" in str(exc):
                self.detail = "Blocked by plugin.pip_auto_install"
            elif "pip install" in str(exc):
                self.detail = "Playwright installation failed. Check pip and package mirror."
            else:
                self.detail = diagnostic(exc)
