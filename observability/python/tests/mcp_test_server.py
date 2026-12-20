"""Local MCP server for SDK integration tests; it never contacts external services."""

from importlib.util import find_spec

if find_spec("mcp.server.mcpserver"):
    from mcp.server.mcpserver import MCPServer
else:
    from mcp.server.fastmcp import FastMCP as MCPServer

server = MCPServer("observability-test")


@server.tool()
def inspect_page(query: str) -> str:
    """Return a deterministic result for an observed tool call."""
    if query == "trigger-failure":
        raise ValueError("private-tool-failure")
    return f"local-result:{query}"


if __name__ == "__main__":
    server.run(transport="stdio")
