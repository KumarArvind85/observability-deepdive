from unittest.mock import Mock

from agents import function_span, generation_span, response_span, set_trace_processors, set_tracing_disabled
import pytest

from playwright_agent_observability import pytest_plugin

set_trace_processors([])
set_tracing_disabled(False)


@pytest.mark.parametrize("version", [None, "4"])
def test_langfuse_ingestion_header_is_opt_in(monkeypatch, version):
    monkeypatch.setenv("LANGFUSE_PUBLIC_KEY", "public")
    monkeypatch.setenv("LANGFUSE_SECRET_KEY", "secret")
    if version is None:
        monkeypatch.delenv("OBS_LANGFUSE_INGESTION_VERSION", raising=False)
    else:
        monkeypatch.setenv("OBS_LANGFUSE_INGESTION_VERSION", version)
    client = Mock()
    constructor = Mock(return_value=client)
    monkeypatch.setattr(pytest_plugin, "Langfuse", constructor)
    monkeypatch.setattr(pytest_plugin, "add_trace_processor", lambda processor: None)
    fixture = pytest_plugin._agent_observability_processor.__wrapped__()
    try:
        next(fixture)
        expected: dict[str, object] = {"public_key": "public", "secret_key": "secret"}
        if version == "4":
            expected["additional_headers"] = {"x-langfuse-ingestion-version": "4"}
        constructor.assert_called_once_with(**expected)
    finally:
        fixture.close()
    client.flush.assert_called_once()


def test_invalid_langfuse_ingestion_version_fails(monkeypatch):
    monkeypatch.setenv("OBS_LANGFUSE_INGESTION_VERSION", "3")
    monkeypatch.setattr(pytest_plugin, "add_trace_processor", lambda processor: None)
    fixture = pytest_plugin._agent_observability_processor.__wrapped__()
    with pytest.raises(ValueError, match="must be unset or 4"):
        next(fixture)


def test_agent_spans_appear_in_report(observe_openai_agents, request):
    with observe_openai_agents():
        with generation_span(model="example-model", usage={"input_tokens": 12, "output_tokens": 3},
                             input=[{"content": "private prompt"}]):
            with function_span(name="browser_click", input="private arguments") as span:
                span.span_data.mcp_data = {"server": "private server"}

    spans = request.node._agent_observability_reports[0]["spans"]
    generation = next(span for span in spans if span["type"] == "generation")
    tool = next(span for span in spans if span["type"] == "function")
    assert generation["usage"] == {"input": 12, "output": 3, "total": 15}
    assert tool["parentId"] == generation["id"]
    assert tool["mcp"] is True
    assert "private" not in str(spans)


def test_missing_usage_is_not_zero(observe_openai_agents, request):
    with observe_openai_agents():
        with generation_span(model="no-usage"):
            pass
    spans = request.node._agent_observability_reports[0]["spans"]
    assert "usage" not in spans[0]
    assert request.node._agent_observability_reports[0]["summary"]["callsWithoutUsage"] == 1
    assert request.node._agent_observability_reports[0]["summary"]["inputTokens"] is None


def test_response_span_usage_is_recorded(observe_openai_agents, request):
    with observe_openai_agents():
        with response_span() as span:
            span.span_data.usage = {"input_tokens": 9, "output_tokens": 4}
    report = request.node._agent_observability_reports[0]
    assert report["summary"]["modelCalls"] == 1
    assert report["summary"]["inputTokens"] == 9
    assert report["summary"]["outputTokens"] == 4


def test_incomplete_span_does_not_hide_original_error(observe_openai_agents, caplog):
    span = None
    with pytest.raises(ValueError, match="original failure"):
        with observe_openai_agents():
            span = generation_span(model="unfinished")
            span.start(mark_as_current=False)
            raise ValueError("original failure")
    assert "SDK spans are still running" in caplog.text
    assert span is not None
    span.finish(reset_current=False)
