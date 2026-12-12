> [English](api.md) | **简体中文**

# REST/WS API 层（core/api）

系统级 API handler 层：一个领域一个文件，供任意渠道扩展（WebUI、CLI 等）复用。业务语义在领域服务里，handler 只做传输适配。

## 模块构成

| 文件 | 领域 |
|------|------|
| `session.py` | 会话 CRUD、消息、run 创建/订阅；WS `session.*` / `tool.*` 消息处理与按会话广播 |
| `run.py` | run 记录查询 |
| `agent.py` | 角色（agent）管理 |
| `llm.py` | 供应商/模型配置与连通性 |
| `auth.py` | 访问钥匙端点（纯传输层：钥匙换设备会话） |
| `owner.py` | 用户资料与设置 |
| `security.py` | 安全配置（守卫、审批策略） |
| `approvals.py` | 带外审批：待批工具列表与裁决 |
| `extension.py` | 扩展管理（列表/启停/装卸/设置/数据/动作，含加载失败可见性） |
| `memory.py` | 记忆查询与管理 |
| `files.py` | 会话附件上传/下载 |
| `fs.py` | WebUI 文件管理器的目录浏览/读/写 |
| `logs.py` | 日志只读检视 |
| `monitoring.py` | token 与缓存统计（全局账本聚合 + 按会话用量） |
| `trash.py` | 回收站列表/恢复/清空 |
| `update.py` | 在线更新 check/apply/status/release notes |

（任务领域 handler 在 `core/task/api.py`，随任务子系统存放，经本包 re-export。）

## 组织约定

- 每个文件导出 `XxxAPIHandler` 类 + `get_xxx_api_handler()` 单例函数，`__init__.py` 统一 re-export。
- 路由挂载在统一服务器的 `_setup_routes()`；本层不自己起服务器、不声明监听地址。
- JSON 请求体解析用 `core/runtime/json_body.py` 共享实现：畸形输入必须 4xx，绝不 500。
- 全部 `/api` 端点在同一访问门禁之后；公开路径的增减必须同步门禁与其测试。

## HTTP / WS 双通道契约

HTTP 与 WS 是同一领域的两个视图：

- 同一业务动作两个入口共享同一领域服务实现（如 run 创建：REST 与 WS 消息 `session.run.create`，响应类型 `session.run.create.response`；WS 侧还有 `session.run.get/cancel/subscribe` 族）。
- **新增/修改 API 必须双通道同步**：字段、语义、广播范围一致；有 parity 契约测试盯守。
- 广播范围两级：全局（所有 WS 客户端）与按会话订阅；选哪级要写进事件登记注释。会话删除等全局事件同时走 HTTP 响应与 WS 广播。
- 领域服务是单一实现：`core/session/service.py` 同时喂 REST 与 WS，handler 不得各写一份业务逻辑。

### 只读轮询走 WS（连接预算减负）

WebUI 的周期探针优先走 WS、WS 断开时回退 HTTP，从而不再占用同源 HTTP/1.1 连接（此前一个挂住的 HTTP 探针会不断叠加，占满 6 连接预算后让无关操作排队）。请求用标准 WS 请求/响应信封 `{id, type, payload}`；响应 payload 与对应 GET 的 body 完全一致，客户端一条代码路径服务两个通道。

| WS 类型 | 对应 | Payload |
|---------|------|---------|
| `system.status` | `GET /api/status` | 完整 status body（`status/version/host/port/commands/extension_routes/ws_clients/system/server`） |
| `system.ping` | —（仅 WS） | `{t}` — 零聚合往返探针，状态栏延迟读数专用；立即回应 |
| `monitoring.stats` | `GET /api/monitoring/stats` | `{success, data}`；可选 `payload.range` 取 `today/7d/30d/all`（非法回退 `all`） |
| `llm.status` | `GET /api/llm/status` | `{success, data}` |
| `extensions.stats` | `GET /api/extensions/stats` | `{success, data}` |

聚合与 HTTP handler 共享（单一真源）：`system.status` 复用 `UnifiedServer._collect_system_status`，其余复用 GET handler 相同的 compute/manager 调用。聚合失败回 `{id, status:"error", payload:{code,message}}`。

HTTP-only 拉取视图（无服务端主动状态可广播；理由见代码注释）：

| 端点 | Payload |
|------|---------|
| `GET /api/monitoring/session/{id}/usage` | `{success, data}` — 全局账本按会话聚合的用量：`{input, output, cache_read, cache_creation, api_calls, context_usage, hit_rate, estimated_rows, model}`。`hit_rate` 分母剔除估算行；`context_usage` 为最新一行的 prompt 规模。这些计数的实时半边走会话订阅的 `run.usage` WS 帧。 |

服务端推送（无 `id`，广播范围 = 全局、所有 WS 客户端）：

| WS 事件 | Payload | 频率 |
|---------|---------|------|
| `system.status.snapshot` | 与 `system.status` 相同的 body | 有 WS 客户端连接时每 30s 一次；服务端单点采集服务所有客户端（取代逐标签页轮询）。状态栏消费它更新 env/内存/运行时长/ws 客户端数；75s 内无快照则自愈拉取一次 `system.status`。 |
| `extension.load_failed` | `{name, path, code, error, hint, source, attempts}` | 每记录一次加载失败发一次（服务端退避重试，故每个退避窗口至多一次）。HTTP 半：`GET /api/extensions` 的 `failed`。 |

会话范围（服务端推送、无 `id`，只发给通过 `session.subscribe` 订阅了该会话的客户端）：

| WS 事件 | Payload | 频率 |
|---------|---------|------|
| `prompt.compressed` | `{session_id, estimated_context_tokens}` | 每次压缩提交一次（空闲定时或 `POST /api/sessions/{id}/compress`）。页面据此重新拉取消息与上下文条：提交时写入的账本行把 `context_usage` 记为下一次请求大小的估算值（用压缩调用 provider 上报的用量校准），下一次真实请求会用实测值覆盖。它是事件总线上 `EventType.PROMPT_COMPRESSED` 的 WS 镜像。 |
| `extension.deps_installing` | `{name, packages, started_at, attempts, last_error}` | 后台 pip 安装开始（或退避窗口到期开始重试）时。HTTP 半：`GET /api/extensions` 的 `deps_installing`。 |
| `extension.deps_progress` | `{name, packages, lines, last_line}` | pip 输出到达时节流推送（每扩展 ≥1s 一次）；不进 events.log 审计。 |
| `extension.deps_installed` | `{name, packages}` | 安装成功时；扩展在下一个监视器 tick 自动热载。 |
| `extension.deps_failed` | `{name, packages, error, attempts, next_retry_at}` | 一次安装尝试失败时；状态条目以 `status=failed` 保留到退避重试或成功。 |
