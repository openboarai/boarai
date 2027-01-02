"""BoarAI MCP clients and extension bridge."""

from .client import MCPClient, MCPClientError, MCPTransportError, StdioMCPClient, create_client
from .config import ContributedMCPServer
from .http import HTTPMCPClient

__all__ = [
    "MCPClient", "MCPClientError", "MCPTransportError", "StdioMCPClient",
    "HTTPMCPClient", "ContributedMCPServer", "create_client",
]
