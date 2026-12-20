"""Opt-in OpenAI Agents SDK observations for pytest-html."""

from contextlib import contextmanager
from datetime import datetime
import inspect
import json
import logging
import os
import sys
from threading import RLock
from collections.abc import Generator, Iterator
from typing import Any, Protocol

import pytest
import pytest_html
from agents import add_trace_processor, trace
from agents.mcp import MCPToolCustomDataContext, MCPToolCustomDataExtractor
from agents.tracing import TracingProcessor, get_current_span, get_current_trace
from langfuse import Langfuse


class _MCPErrorExtractorFactory(Protocol):
    def __call__(self, existing: MCPToolCustomDataExtractor | None = None) -> MCPToolCustomDataExtractor: ...


class _Processor(TracingProcessor):
    def __init__(self) -> None:
        self.runs: dict[str, dict[str, Any]] = {}
        self.lock = RLock()

    def on_trace_start(self, trace: Any) -> None:
        with self.lock:
            if trace.trace_id in self.runs:
                self.runs[trace.trace_id]["started"] = True

    def on_trace_end(self, trace: Any) -> None:
        pass

    def on_span_start(self, span: Any) -> None:
        with self.lock:
            run = self.runs.get(span.trace_id)
            if run is None:
                return
            data = span.span_data
            name = f"tool.{data.name}" if data.type == "function" else f"openai.{data.type}"
            parent = run["observations"].get(span.parent_id) if span.parent_id else run["root"]
            if run["root"] is not None and parent is None:
                run["errors"].append("SDK span parent was not observed")
                return
            remote = None
            if parent is not None:
                kind = "generation" if data.type in ("generation", "response") else "tool" if data.type == "function" else "span"
                remote = parent.start_observation(name=name, as_type=kind, metadata={"sdkType": data.type})
            run["observations"][span.span_id] = remote
            run["records"][span.span_id] = {
                "id": span.span_id,
                "parentId": span.parent_id,
                "type": data.type,
                "name": name,
                "startedAt": span.started_at,
                "error": False,
            }

    def on_span_end(self, span: Any) -> None:
        with self.lock:
            run = self.runs.get(span.trace_id)
            if run is None:
                return
            record = run["records"].get(span.span_id)
            if record is None:
                run["errors"].append("SDK span start was not observed")
                return
            data = span.span_data
            record["endedAt"] = span.ended_at
            if span.started_at and span.ended_at:
                record["durationMs"] = round(
                    (datetime.fromisoformat(span.ended_at.replace("Z", "+00:00")) -
                     datetime.fromisoformat(span.started_at.replace("Z", "+00:00"))).total_seconds() * 1000
                )
            record["error"] = record["error"] or span.error is not None
            usage = None
            if data.type in ("generation", "response"):
                record["model"] = data.model if data.type == "generation" else getattr(data.response, "model", None)
                raw_usage = data.usage or {}
                input_tokens = raw_usage.get("input_tokens")
                output_tokens = raw_usage.get("output_tokens")
                if isinstance(input_tokens, int) and isinstance(output_tokens, int):
                    usage = {"input": input_tokens, "output": output_tokens, "total": input_tokens + output_tokens}
                    record["usage"] = usage
            elif data.type == "function":
                record["mcp"] = bool(data.mcp_data)
            remote = run["observations"].get(span.span_id)
            if remote is not None:
                remote.update(
                    model=record.get("model"),
                    usage_details=usage,
                    level="ERROR" if record["error"] else "DEFAULT",
                    status_message="[error details omitted]" if record["error"] else None,
                    metadata={"sdkType": data.type, "mcp": record.get("mcp", False)},
                )
                remote.end()

    def shutdown(self) -> None:
        pass

    def force_flush(self) -> None:
        pass

    def mark_mcp_error(self) -> None:
        trace = get_current_trace()
        if trace is None:
            return
        span = get_current_span()
        with self.lock:
            run = self.runs.get(trace.trace_id)
            if run is None:
                return
            if span is None or span.trace_id != trace.trace_id or span.span_data.type != "function":
                run["errors"].append("MCP error could not be correlated with an SDK function span")
                return
            record = run["records"].get(span.span_id)
            if record is None:
                run["errors"].append("MCP error function span was not observed")
                return
            record["error"] = True


@pytest.fixture(scope="session")
def _agent_observability_processor() -> Iterator[tuple[_Processor, Langfuse | None]]:
    processor = _Processor()
    add_trace_processor(processor)
    public_key = os.getenv("LANGFUSE_PUBLIC_KEY")
    secret_key = os.getenv("LANGFUSE_SECRET_KEY")
    if bool(public_key) != bool(secret_key):
        raise ValueError("Both LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY must be configured")
    ingestion_version = os.getenv("OBS_LANGFUSE_INGESTION_VERSION")
    if ingestion_version not in (None, "4"):
        raise ValueError("OBS_LANGFUSE_INGESTION_VERSION must be unset or 4")
    headers = {"x-langfuse-ingestion-version": "4"} if ingestion_version == "4" else None
    if public_key and secret_key:
        client = (
            Langfuse(public_key=public_key, secret_key=secret_key, additional_headers=headers)
            if headers else Langfuse(public_key=public_key, secret_key=secret_key)
        )
    else:
        client = None
    try:
        yield processor, client
    finally:
        if client:
            client.flush()


@pytest.fixture
def observe_mcp_errors(
    _agent_observability_processor: tuple[_Processor, Langfuse | None],
) -> _MCPErrorExtractorFactory:
    """Wrap an SDK MCP custom-data extractor to record server-reported errors."""
    processor, _ = _agent_observability_processor

    def wrap(existing: MCPToolCustomDataExtractor | None = None) -> MCPToolCustomDataExtractor:
        async def extract(context: MCPToolCustomDataContext) -> dict[str, Any] | None:
            if context.is_error is True:
                processor.mark_mcp_error()
            if existing is None:
                return None
            value = existing(context)
            return await value if inspect.isawaitable(value) else value

        return extract

    return wrap


@pytest.fixture
def observe_openai_agents(request: pytest.FixtureRequest, _agent_observability_processor: tuple[_Processor, Langfuse | None]):
    """Return a context manager around an OpenAI Agents SDK run."""
    processor, client = _agent_observability_processor
    reports: list[dict[str, Any]] = []
    request.node._agent_observability_reports = reports

    @contextmanager
    def observe() -> Generator[None, None, None]:
        sdk_trace = trace("pytest agent run")
        root = client.start_observation(name="pytest agent run", as_type="agent", metadata={"testId": request.node.nodeid}) if client else None
        run: dict[str, Any] = {"root": root, "records": {}, "observations": {}, "errors": [], "started": False}
        with processor.lock:
            processor.runs[sdk_trace.trace_id] = run
        try:
            with sdk_trace:
                if not run["started"]:
                    raise RuntimeError("OpenAI Agents tracing is disabled")
                yield
        finally:
            original_error = sys.exc_info()[1]
            with processor.lock:
                processor.runs.pop(sdk_trace.trace_id, None)
            if root is not None:
                root.end()
                client.flush()
            records = list(run["records"].values())
            if any("endedAt" not in record for record in records):
                run["errors"].append("SDK spans are still running; await completion before leaving the observation")
            generations = [record for record in records if record["type"] in ("generation", "response")]
            measured = [record["usage"] for record in generations if "usage" in record]
            reports.append({
                "summary": {
                    "modelCalls": len(generations),
                    "callsWithoutUsage": len(generations) - len(measured),
                    "inputTokens": sum(usage["input"] for usage in measured) if measured else None,
                    "outputTokens": sum(usage["output"] for usage in measured) if measured else None,
                    "toolCalls": sum(record["type"] == "function" for record in records),
                    "mcpCalls": sum(bool(record.get("mcp")) for record in records),
                    "errors": sum(record["error"] for record in records),
                    "cost": None,
                },
                "spans": records,
                "errors": run["errors"],
            })
            if run["errors"]:
                message = "; ".join(run["errors"])
                if original_error is not None:
                    logging.getLogger(__name__).error("Agent observability failed: %s", message)
                else:
                    raise RuntimeError(message)

    return observe


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item: pytest.Item, call: pytest.CallInfo[Any]):
    outcome = yield
    report = outcome.get_result()
    if report.when == "call":
        reports = getattr(item, "_agent_observability_reports", [])
        if reports:
            extras = getattr(report, "extras", [])
            extras.append(pytest_html.extras.text(json.dumps(reports, indent=2), name="Agent observability"))
            report.extras = extras
