# Connect MCP servers

For an existing server, open **Extensions → MCP → mcp_servers → Settings**.
Add its Streamable HTTP URL or choose HTTP + SSE for a legacy endpoint.
**Test connection** initializes a temporary session, lists operations and closes
it. It never calls a remote tool. Save to register the tools immediately.

The built-in `mcp_servers` extension reads `<data>/config/mcp.json`.
The panel imports HTTP/SSE entries in this format. Configure trusted local
commands directly in the file, then select **Refresh**.

```json
{
  "mcpServers": {
    "example": {
      "url": "https://example.com/mcp",
      "timeout": 15,
      "tool_timeout": 120,
      "enabled": true,
      "disabledTools": []
    }
  }
}
```

An extension can also own servers through `manifest.yaml`. Read `common.md`
for the extension entry point and lifecycle. Give servers unique names
across extensions and the user configuration.

```yaml
contributes:
  mcp_servers:
    - name: remote
      url: https://example.com/mcp
      transport: http
    - name: local
      command: python
      args: ["-u", "/path/to/server.py"]
      cwd: /path/to
      env: {}
      timeout: 30
      tool_timeout: 120
```

- Supply exactly one of `command` (stdio) or `url` (HTTP). Use `transport: sse`
  for a legacy SSE URL. HTTP headers belong in the private configuration file.
  Never commit credentials. Local commands run with the server process's privileges.
- `timeout` applies to setup, discovery and health checks. `tool_timeout`
  controls remote calls independently. Both are positive seconds.
- The bridge registers `mcp_<server>_<tool>` with a complete input schema and
  the dangerous category. Agent allowlists and session approvals still apply.
  Names outside the provider character or length limits receive a hash suffix.
- `disabledTools` lists original remote tool names. A server advertising
  resources or prompts also gets list/read or list/get operations.
- Text and structured results are preserved. Supported images are delivered
  through the active run's vision route. Chat history excludes base64 blocks.
  A text-only model without a vision slot receives image metadata only.
- Disconnects trigger backoff and rediscovery. Never assume a timed-out action
  failed on the device. Inspect its state before repeating a write or gesture.
- Disable or unload to unregister tools and close sessions and subprocesses.

Implementation lives in `boarai/core/extension/mcp/`.
