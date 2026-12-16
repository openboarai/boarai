# 共享浏览器环境

在「设置 → 基础 → 浏览器环境」开启服务，选择 Chromium 并点击「安装 / 修复」。已有环境可以直接点击「测试启动」。这两个操作会保存设置。启动测试只在本机打开测试页面并点击按钮，不检查外网连通性。更改设置会关闭正在使用的浏览器会话。

浏览器运行在 BoarAI 所在机器。Windows、macOS 和 Linux 使用同一套 Playwright 异步接口。选择 Chrome 或 Edge 时请在该机器安装对应浏览器。无桌面的服务器保留后台模式。默认关闭，启动 BoarAI 不会自动下载浏览器。仅安装 Python 依赖时使用扩展安装策略和 pip 镜像。Chromium 使用 Playwright 自己的下载源和缓存。也可以在 BoarAI 使用的 Python 环境运行以下命令。

```sh
python -m pip install "playwright>=1.58,<2"
python -m playwright install chromium
```

Linux 缺少动态库时，由管理员按 [Playwright 安装说明](https://playwright.dev/python/docs/browsers) 安装系统依赖。Docker 可选用 `docker build -f Dockerfile.browser -t boarai:browser .`。镜像使用 UID 10001，需要对挂载的 /data 有写权限，建议使用 init 进程。宿主机需要允许 Chromium 沙箱所需的用户命名空间和系统调用，见 [官方 Docker 配置](https://playwright.dev/python/docs/docker)。镜像中源码只读，升级请重建镜像。

## 扩展调用

```python
status = await api.call_service("browser_runtime", "status")
if status["enabled"]:
    result = await api.call_service(
        "browser_runtime", "fetch", {"url": "https://example.com"}, timeout=85
    )
    if result["ok"]:
        print(result["title"], result["text"])
```

- 通过注入的 api 调用。扩展被禁用或卸载时需处理 ServiceError。除 status 外，调用返回 ok 和结果或 error。耗时操作请显式设置超时，默认服务超时只有 5 秒。
- fetch、screenshot、pdf 可只传 url，使用临时上下文并自动释放。截图和 PDF 返回 bytes，调用方负责文件权限。仅截图支持 full_page。
- 需要多步操作时用 session_create，保存返回的 session_id。随后每次传入同一 ID，最后在 finally 里调用 session_close。会话按扩展名和 ID 隔离，同一会话按顺序调用。
- navigate 传 url。snapshot 返回文本和元素编号。click 传 ref，fill 传 ref、text，操作后重新获取快照。press 传 key，scroll 传 delta，wait 传 text，extract 传 selector。tabs 可传从 0 开始的 index 切换页面。
- 登入保留默认关闭。启用后聊天按会话保存，其他扩展需显式传 persistent=true 和稳定的 session_id。正常关闭时将 Cookie 与本地存储以明文 JSON 写入数据目录 extensions/data/browser_runtime/profiles。请保护数据目录。清除登录数据会关闭全部上下文并删除保存的登录文件。不会读取个人浏览器配置。
- browser_tools 提供 10 个聊天工具。截图写入当前工作区。打开、点击、填写、按键、截图按危险操作交给现有审批策略。禁止向模型提交密码和验证码。web_fetch 优先直接抓取，空正文或 JS 占位页才尝试本地渲染，最后才尝试用户已授权的 Reader。
- 浏览器仅允许公网 HTTP(S) 的 80、443 端口，使用本机回环 SOCKS5 代理进行 DNS 校验，不继承系统代理。禁用 Service Worker、WebSocket 和自动下载，部分网站可能无法正常工作。代理是同机可访问的临时监听器。进程内扩展仍需信任，生产环境建议额外配置网络出口限制。
