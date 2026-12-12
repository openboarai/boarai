> **English** | [简体中文](api_zh.md)

# REST/WS API Layer (core/api)

System-level API handlers: one file per domain, reusable by any channel extension (WebUI, CLI, ...). Business semantics live in domain services; handlers only adapt the transport.

## Modules

| File | Domain |
|------|--------|
| `session.py` | Session CRUD, messages, run create/subscribe; WS `session.*` / `tool.*` message handling and per-session broadcast |
| `run.py` | Run record queries |
| `agent.py` | Agent (persona) management |
| `llm.py` | Provider/model configuration and connectivity |
| `auth.py` | Access-key endpoints (pure transport: mint device sessions from the access key) |
| `owner.py` | User profile and settings |
| `security.py` | Security configuration (guards, approval policy) |
| `approvals.py` | Out-of-band approvals: list and resolve pending tool approvals |
| `extension.py` | Extension management (list/enable/install/settings/data/actions, incl. load-failure visibility) |
| `memory.py` | Memory queries and management |
| `files.py` | Session attachment upload/download |
| `fs.py` | Directory browse/read/write for the WebUI file manager |
| `logs.py` | Read-only log inspection |
| `monitoring.py` | Token & cache statistics (global ledger aggregation + per-session usage) |
| `trash.py` | Recycle bin list/restore/empty |
| `update.py` | Online update check/apply/status/release notes |

(The task-domain handler lives in `core/task/api.py` with its subsystem and is re-exported through this package.)

## Organisation conventions

- Every file exports an `XxxAPIHandler` class plus a `get_xxx_api_handler()` singleton function; `__init__.py` re-exports them uniformly.
- Routes are mounted by the unified server's `_setup_routes()`; this layer never starts a server and never declares a listen address.
- JSON request bodies are parsed with the shared `core/runtime/json_body.py`: malformed input must produce 4xx, never 500.
- All `/api` endpoints sit behind the same access gate; adding/removing public paths must update the gate and its tests together.

## HTTP / WS dual-channel contract

HTTP and WS are two views of the same domain:

- The same business action shares one domain-service implementation across both entries (e.g. run creation: REST and the WS message `session.run.create`, response type `session.run.create.response`; the WS side also has the `session.run.get/cancel/subscribe` family).
- **Adding/changing an API requires dual-channel sync**: fields, semantics and broadcast scope must match; a parity contract test guards this.
- Broadcast scope has two levels: global (all WS clients) and per-session subscription; the chosen level is documented in the event registration comment. Global events such as session deletion go out over both the HTTP response and the WS broadcast.
- The domain service is the single implementation: `core/session/service.py` feeds both REST and WS; handlers must not each carry their own copy of business logic.

### Read-only polling over WS (connection-budget relief)

The WebUI's periodic probes are served over WS first and fall back to HTTP when the socket is down, so they stop consuming same-origin HTTP/1.1 connections (a hung HTTP probe used to pile up until the 6-connection budget was exhausted and unrelated operations queued). Request shape is the standard WS request/response envelope `{id, type, payload}`; the response payload mirrors the matching GET body exactly, so one client code path serves both channels.

| WS type | Mirrors | Payload |
|---------|---------|---------|
| `system.status` | `GET /api/status` | full status body (`status/version/host/port/commands/extension_routes/ws_clients/system/server`) |
| `system.ping` | — (WS only) | `{t}` — zero-aggregation round-trip probe used by the statusbar latency readout; answers immediately |
| `monitoring.stats` | `GET /api/monitoring/stats` | `{success, data}`; optional `payload.range` in `today/7d/30d/all` (invalid falls back to `all`) |
| `llm.status` | `GET /api/llm/status` | `{success, data}` |
| `extensions.stats` | `GET /api/extensions/stats` | `{success, data}` |

Aggregation is shared with the HTTP handlers (single source of truth): `system.status` reuses `UnifiedServer._collect_system_status`, the others reuse the same compute/manager calls the GET handlers use. An aggregation failure answers `{id, status:"error", payload:{code,message}}`.

HTTP-only pull views (no server-push state to broadcast; noted in code):

| Endpoint | Payload |
|----------|---------|
| `GET /api/monitoring/session/{id}/usage` | `{success, data}` — per-session usage totals from the global ledger: `{input, output, cache_read, cache_creation, api_calls, context_usage, hit_rate, estimated_rows, model}`. `hit_rate`'s denominator excludes estimated rows; `context_usage` is the latest row's prompt size. The live half of these counters rides the session-subscribed `run.usage` WS frames. |

Server-pushed (no `id`, broadcast scope = global, all WS clients):

| WS event | Payload | Cadence |
|----------|---------|---------|
| `system.status.snapshot` | the same body as `system.status` | every 30s while at least one WS client is connected; one server-side collection serves ALL clients (replaces per-tab status polling). The statusbar consumes this for env/memory/uptime/ws-clients and self-heals with a `system.status` pull when no snapshot arrives within 75s. |
| `extension.load_failed` | `{name, path, code, error, hint, source, attempts}` | one per recorded load failure (server backs off retries, so at most one per backoff window). HTTP half: `GET /api/extensions` `failed`. |

Session-scoped (server-pushed, no `id`, delivered only to clients subscribed to the session via `session.subscribe`):

| WS event | Payload | Cadence |
|----------|---------|---------|
| `prompt.compressed` | `{session_id, estimated_context_tokens}` | once whenever a compression commits (idle timer or `POST /api/sessions/{id}/compress`). The page reloads its messages and its context bar: the ledger row written at commit carries `context_usage` = an estimate of the next request's size (calibrated against the compression call's provider-reported usage), which the next real request replaces with a measurement. Mirror of `EventType.PROMPT_COMPRESSED` on the event bus. |
| `extension.deps_installing` | `{name, packages, started_at, attempts, last_error}` | when a background pip install starts (or a backoff window expires and a retry begins). HTTP half: `GET /api/extensions` `deps_installing`. |
| `extension.deps_progress` | `{name, packages, lines, last_line}` | throttled (≥1s apart per extension) while pip output arrives; excluded from the events.log audit trail. |
| `extension.deps_installed` | `{name, packages}` | once the install succeeds; the extension hot-loads on the next watcher tick. |
| `extension.deps_failed` | `{name, packages, error, attempts, next_retry_at}` | when an install attempt fails; the state entry stays visible with `status=failed` until the backoff retry or success. |
