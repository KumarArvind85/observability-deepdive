"""Opt-in live Langfuse check using a scripted SDK agent and local MCP server."""

from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import time
from urllib.parse import urlparse

import truststore

truststore.inject_into_ssl()

import httpx
import pytest


def main() -> None:
    if os.environ.get("OBS_LIVE_VALIDATION") != "1":
        raise RuntimeError("Set OBS_LIVE_VALIDATION=1 only after approving the live Langfuse test")
    public_key = os.environ.get("LANGFUSE_PUBLIC_KEY")
    secret_key = os.environ.get("LANGFUSE_SECRET_KEY")
    base_url = os.environ.get("LANGFUSE_BASE_URL")
    report_path = os.environ.get("OBS_LIVE_REPORT_PATH")
    if not public_key or not secret_key or not base_url or not report_path:
        raise RuntimeError("Langfuse keys, LANGFUSE_BASE_URL and OBS_LIVE_REPORT_PATH are required")
    parsed = urlparse(base_url)
    if parsed.username or parsed.password or (
        parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1"))
    ):
        raise RuntimeError("Langfuse must use HTTPS or a loopback HTTP endpoint, without credentials in its URL")

    start = datetime.now(timezone.utc) - timedelta(minutes=1)
    test = Path(__file__).with_name("test_mcp_integration.py")
    expect_mcp_error = os.environ.get("OBS_LIVE_MCP_ERROR") == "1"
    test_name = (
        "test_real_mcp_failure_is_reported_without_private_details"
        if expect_mcp_error else "test_real_agent_invokes_local_mcp_server"
    )
    result = pytest.main([str(test) + "::" + test_name, "-q",
                          "--html=" + report_path, "--self-contained-html"])
    if result != 0:
        raise RuntimeError("Python MCP integration test failed")

    url = base_url.rstrip("/") + "/api/public/v2/observations"
    params = {
        "fields": "core,basic,usage,io,metadata,model",
        "fromStartTime": start.isoformat(),
        "toStartTime": (datetime.now(timezone.utc) + timedelta(minutes=1)).isoformat(),
        "limit": "100",
    }
    with httpx.Client(auth=(public_key, secret_key), timeout=15) as client:
        for _ in range(12):
            response = client.get(url, params={**params, "name": "pytest agent run"})
            response.raise_for_status()
            roots = [
                item for item in response.json()["data"]
                if isinstance(item.get("metadata"), dict)
                and str(item["metadata"].get("testId", "")).endswith(
                    "test_mcp_integration.py::" + test_name
                )
            ]
            if len(roots) == 1:
                root = roots[0]
                response = client.get(url, params={**params, "traceId": root["traceId"]})
                response.raise_for_status()
                data = response.json()["data"]
                generations = [item for item in data if item.get("name") == "openai.generation"]
                tools = [item for item in data if item.get("name") == "tool.inspect_page"]
                if len(generations) == 2 and len(tools) == 1:
                    if any(marker in str(data) for marker in (
                        "private-task", "private-query", "trigger-failure", "private-tool-failure", "local-result"
                    )):
                        raise RuntimeError("Synthetic content leaked into Langfuse")
                    if any(item.get("usageDetails", {}).get("input") != 10
                           or item.get("usageDetails", {}).get("output") != 3 for item in generations):
                        raise RuntimeError("Langfuse generation usage did not match the test report")
                    tool = tools[0]
                    if (tool.get("level") == "ERROR") != expect_mcp_error:
                        raise RuntimeError("Langfuse MCP error status did not match the test report")
                    if tool.get("metadata", {}).get("mcp") is not True:
                        raise RuntimeError("Langfuse MCP marker missing")
                    by_id = {item["id"]: item for item in data}
                    parent = tool.get("parentObservationId")
                    visited = set()
                    while parent and parent != root["id"] and parent not in visited:
                        visited.add(parent)
                        parent = by_id.get(parent, {}).get("parentObservationId")
                    if parent != root["id"]:
                        raise RuntimeError("Langfuse MCP tool is not nested under the Python agent run")
                    print(f"Verified Python Langfuse API trace {root['traceId']} using a scripted model")
                    return
            time.sleep(5)
    raise RuntimeError("Python observations were not found in Langfuse before timeout")


if __name__ == "__main__":
    main()
