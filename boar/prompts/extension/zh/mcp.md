# 连接 MCP 服务

已有 HTTP 服务时，打开 **扩展 → MCP → mcp_servers → 设置**，点击 **添加服务**，填写名称和完整 URL。默认使用 Streamable HTTP，旧版服务可选 HTTP + SSE。**测试连接** 只握手、列出工具并关闭临时会话。点击 **保存** 后工具立即注册。

内置扩展从 `<数据目录>/config/mcp.json` 读取配置。面板可以导入下列格式的 HTTP/SSE 配置。本地命令由用户直接写入文件，再点击 **刷新**。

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

扩展也可以在自己的 `manifest.yaml` 中声明服务。扩展入口和生命周期见 `common.md`。请确保各扩展和用户配置中的服务名称互不重复。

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

- `command` 和 `url` 二选一。前者启动 stdio 子进程，后者默认使用 Streamable HTTP。旧版 SSE 地址要指定 `transport: sse`。需要鉴权时，在本机配置文件中设置 `headers`，不要将密钥提交到仓库。本地命令继承 BoarAI 进程权限，只运行可信命令。
- `timeout` 控制握手、发现和健康检查，`tool_timeout` 独立控制工具调用，两者单位都是秒。
- 工具按 `mcp_<服务名>_<工具名>` 注册，保留原始输入 Schema。名称过长或含不兼容字符时使用哈希后缀。工具默认按危险操作分类，受智能体白名单和会话审批策略约束。
- `disabledTools` 填原始工具名。服务声明资源或提示词能力时，还会提供相应的列举、读取或获取工具。
- 文本和结构化结果都会传递给会话。支持的图片交给当前运行的视觉通道，会话历史不保存图片编码。纯文本模型未配置视觉模型时只能得到图片元数据。
- 断线后自动退避重连并重新发现工具。远端可能已经执行超时的操作，重试写入或手势前先确认实际状态。
- 停用或卸载时注销工具、关闭会话并回收子进程。

实现位于 `boarai/core/extension/mcp/`。
