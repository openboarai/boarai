# Shared browser runtime

Use **Settings → General → Browser environment**. Enable it, select Chromium and choose **Install / repair**. The launch test clicks a local test page on the server. Install and test save edits first. Changing settings closes active contexts. The optional Chrome and Edge channels require a local browser on the BoarAI host. Keep headless mode for servers.

Playwright is optional. Install it in the server's Python environment with `python -m pip install "playwright>=1.58,<2"` and `python -m playwright install chromium` if automatic pip installation is disabled. Browser downloads use Playwright's own cache. Linux may require [system packages](https://playwright.dev/python/docs/browsers). Build the optional image with `docker build -f Dockerfile.browser -t boarai:browser .`. Give UID 10001 write access to /data and allow the [Chromium sandbox](https://playwright.dev/python/docs/docker). Rebuild to upgrade the read-only application.

```python
status = await api.call_service("browser_runtime", "status")
if status["enabled"]:
    result = await api.call_service(
        "browser_runtime", "fetch", {"url": "https://example.com"}, timeout=85
    )
    if result["ok"]:
        print(result["title"], result["text"])
```

Use the injected extension API and handle ServiceError if the provider is unavailable. Standalone fetch, screenshot and pdf calls take a URL and use temporary contexts. Binary results are under bytes. For interactive use, obtain session_id from session_create and pass it to navigate, snapshot, click, fill, press, scroll, wait, extract or tabs. Send one request at a time. Call session_close in finally. Keys are scoped to the caller. The default service timeout is five seconds.

When persistence is enabled, chats save cookies and local storage as plaintext JSON under extensions/data/browser_runtime/profiles in the data directory. Extensions must opt in with persistent=true and a stable session_id. Protect this directory and use Clear sign-ins to remove saved states. Never put credentials in chat. The browser uses a temporary loopback SOCKS5 listener for public HTTP(S) on ports 80 and 443. Service workers, WebSockets and automatic downloads are disabled. Keep production network egress controls in place and only load trusted extensions.
