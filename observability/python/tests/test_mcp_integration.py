import asyncio
import json
from pathlib import Path
import sys

from agents import Agent, Model, ModelResponse, Runner, Usage, generation_span, set_trace_processors, set_tracing_disabled
from agents.mcp import MCPServerStdio
from openai.types.responses import ResponseFunctionToolCall, ResponseOutputMessage, ResponseOutputText

set_trace_processors([])
set_tracing_disabled(False)


class ScriptedModel(Model):
    def __init__(self, query="private-query"):
        self.calls = 0
        self.received_tool_result = False
        self.query = query

    async def get_response(self, system_instructions, input, model_settings, tools, output_schema, handoffs, tracing, **kwargs):
        self.calls += 1
        with generation_span(model="offline-test-model", usage={"input_tokens": 10, "output_tokens": 3}):
            if self.calls == 1:
                output = [ResponseFunctionToolCall(
                    type="function_call", name="inspect_page", call_id="call-1",
                    arguments=json.dumps({"query": self.query}),
                )]
            else:
                expected = "Error" if self.query == "trigger-failure" else f"local-result:{self.query}"
                self.received_tool_result = expected in str(input)
                output = [ResponseOutputMessage(
                    id="msg-1", type="message", role="assistant", status="completed",
                    content=[ResponseOutputText(type="output_text", text="completed", annotations=[])],
                )]
            return ModelResponse(output=output, usage=Usage(requests=1, input_tokens=10, output_tokens=3, total_tokens=13), response_id=None)

    def stream_response(self, *args, **kwargs):
        raise NotImplementedError("Streaming is not supported by this test model")


def test_real_agent_invokes_local_mcp_server(observe_openai_agents, request):
    async def execute():
        path = str(Path(__file__).with_name("mcp_test_server.py"))
        async with MCPServerStdio(params={"command": sys.executable, "args": ["-u", path]}, name="local-test") as server:
            model = ScriptedModel()
            agent = Agent(name="test-agent", model=model, mcp_servers=[server])
            with observe_openai_agents():
                result = await Runner.run(agent, "private-task")
            return result, model

    result, model = asyncio.run(execute())
    assert result.final_output == "completed"
    assert model.received_tool_result
    report = request.node._agent_observability_reports[0]
    assert report["summary"]["modelCalls"] == 2
    assert report["summary"]["inputTokens"] == 20
    assert report["summary"]["outputTokens"] == 6
    tools = [span for span in report["spans"] if span["type"] == "function"]
    assert len(tools) == 1
    assert tools[0]["name"] == "tool.inspect_page"
    assert tools[0]["mcp"] is True
    assert tools[0]["parentId"] in {span["id"] for span in report["spans"]}
    assert "private-task" not in str(report)
    assert "private-query" not in str(report)
    assert "local-result" not in str(report)


def test_real_mcp_failure_is_reported_without_private_details(observe_openai_agents, observe_mcp_errors, request):
    extracted = []

    async def existing_extractor(context):
        extracted.append(context.is_error)
        return {"existing": "preserved"}

    async def execute():
        path = str(Path(__file__).with_name("mcp_test_server.py"))
        async with MCPServerStdio(
            params={"command": sys.executable, "args": ["-u", path]},
            name="local-test",
            custom_data_extractor=observe_mcp_errors(existing_extractor),
        ) as server:
            model = ScriptedModel("trigger-failure")
            agent = Agent(name="test-agent", model=model, mcp_servers=[server])
            with observe_openai_agents():
                result = await Runner.run(agent, "private-task")
            return result, model

    result, model = asyncio.run(execute())
    assert result.final_output == "completed"
    assert model.received_tool_result
    assert extracted == [True]
    output = next(item for item in result.new_items if item.type == "tool_call_output_item")
    assert output.custom_data == {"existing": "preserved"}
    report = request.node._agent_observability_reports[0]
    assert report["summary"]["errors"] == 1
    tool = next(span for span in report["spans"] if span["type"] == "function")
    assert tool["error"] is True
    assert "private-task" not in str(report)
    assert "trigger-failure" not in str(report)
    assert "private-tool-failure" not in str(report)
