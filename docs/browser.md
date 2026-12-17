# Shared browser runtime

Use **Settings → General → Browser environment**. Changes save automatically. Press Enter or leave a numeric field to save it. Enabling sharing with Playwright installed runs a local launch test. Use **Install / repair and test** for missing dependencies. Changing resource limits, timeouts or dynamic rendering keeps sessions open. Disabling sharing or changing browser, headless mode or sign-in persistence closes active contexts. The optional Chrome and Edge channels require a local browser on the BoarAI host. Keep headless mode for servers.

Playwright is optional. Install it in the server's Python environment with `python -m pip install "playwright>=1.58,<2"` and `python -m playwright install chromium` if automatic pip installation is disabled. Browser downloads use Playwright's own cache. Linux may require [system packages](https://playwright.dev/python/docs/browsers). Docker system dependencies installed inside a running container are lost on recreation, so install them when building the image for persistence. The [Chromium sandbox](https://playwright.dev/python/docs/docker) requires a non-root user and compatible host configuration.

The three Compose builds install Playwright, Chromium and Linux dependencies in the image. They run as root and set `BOARAI_BROWSER_DISABLE_SANDBOX=1`, disabling Chromium's own sandbox while retaining container isolation. This reduces isolation. To enable the sandbox, run as a non-root user with access to the data directory, configure host namespaces and seccomp, and remove the environment variable. PyPI and GitHub builds require a BoarAI version that supports this setting.

The `browser_tools` extension provides the shared browser. Turning off AI browser actions closes chat sessions while web_fetch rendering remains independently available. The legacy service name `browser_runtime` still works.

```python
status = await api.call_service("browser_tools", "status")
if status["enabled"]:
    result = await api.call_service(
        "browser_tools", "fetch", {"url": "https://example.com"}, timeout=85
    )
    if result["ok"]:
        print(result["title"], result["text"])
```

Use the injected extension API and handle ServiceError if the provider is unavailable. Standalone fetch, screenshot and pdf calls take a URL and use temporary contexts. Binary results are under bytes. For interactive use, obtain session_id from session_create and pass it to navigate, snapshot, click, fill, press, scroll, wait, extract or tabs. Send one request at a time. Call session_close in finally. Keys are scoped to the caller. The default service timeout is five seconds.

When persistence is enabled, chats save cookies and local storage as plaintext JSON under extensions/data/browser_tools/profiles (existing profiles remain under extensions/data/browser_runtime/profiles) in the data directory. Extensions must opt in with persistent=true and a stable session_id. Protect this directory and use Clear sign-ins to remove saved states. Never put credentials in chat. The browser uses a temporary loopback SOCKS5 listener for public HTTP(S) on ports 80 and 443. Service workers, WebSockets and automatic downloads are disabled. Keep production network egress controls in place and only load trusted extensions.
