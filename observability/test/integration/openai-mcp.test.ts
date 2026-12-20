import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import {
  Agent, MCPServerStdio, Usage, run, setTraceProcessors, setTracingDisabled,
  type Model, type ModelRequest, type ModelResponse,
} from '@openai/agents';
import { OpenAIAgentsObserver } from '../../src/openai-agents.js';
import { attr, byName, memoryTracing, parentId } from '../helpers.js';
import { ScriptedModel } from './scripted-model.js';

test('real SDK agent invokes a local MCP server and records its trace', async () => {
  const python = process.env.OBS_TEST_PYTHON;
  assert.ok(python, 'Set OBS_TEST_PYTHON to a Python interpreter with the MCP SDK installed');
  const observer = new OpenAIAgentsObserver();
  const extractedErrors: boolean[] = [];
  const server = new MCPServerStdio({
    command: python,
    args: ['-u', resolve('python', 'tests', 'mcp_test_server.py')],
    name: 'local-test',
    customDataExtractor: observer.mcpErrorExtractor((context) => {
      extractedErrors.push(context.isError === true);
      return { existingExtractor: 'preserved' };
    }),
  });

  const memory = memoryTracing();
  setTracingDisabled(false);
  setTraceProcessors([observer]);
  try {
    await server.connect();
    const model = new ScriptedModel();
    const agent = new Agent({ name: 'test-agent', model, mcpServers: [server] });
    const result = await observer.observe(() => run(agent, 'private-task'));
    assert.equal(result.finalOutput, 'completed');
    assert.equal(model.receivedToolResult, true);
    await memory.tracing.flush();
    const spans = memory.spans();
    const tool = byName(spans, 'tool.inspect_page')[0];
    assert.ok(tool, 'SDK did not emit an MCP function span');
    assert.equal(attr(tool, 'langfuse.observation.metadata.mcp'), true);
    assert.notEqual(attr(tool, 'langfuse.observation.level'), 'ERROR');
    assert.deepEqual(extractedErrors, [false]);
    const output = result.newItems.find((item) => item.type === 'tool_call_output_item');
    assert.deepEqual(output?.customData, { existingExtractor: 'preserved' });
    assert.equal(byName(spans, 'openai.generation').length, 2);
    const root = byName(spans, 'openai-agents.run')[0]!;
    let parent = parentId(tool);
    const visited = new Set<string>();
    while (parent && parent !== root.spanContext().spanId && !visited.has(parent)) {
      visited.add(parent);
      const ancestor = spans.find((span) => span.spanContext().spanId === parent);
      parent = ancestor && parentId(ancestor);
    }
    assert.equal(parent, root.spanContext().spanId, 'MCP tool must descend from the observed agent run');
    const usage = attr(root, 'langfuse.observation.metadata.usage') as { totalTokens: number; llmCalls: number };
    assert.equal(usage.totalTokens, 26);
    assert.equal(usage.llmCalls, 2);
    assert.doesNotMatch(JSON.stringify(spans.map((span) => span.attributes)), /private-task|private-query|local-result/);
  } finally {
    await server.close();
    setTraceProcessors([]);
    await memory.close();
  }
});

test('parallel MCP results mark only the failed tool span', async () => {
  const python = process.env.OBS_TEST_PYTHON;
  assert.ok(python, 'Set OBS_TEST_PYTHON to a Python interpreter with the MCP SDK installed');
  const observer = new OpenAIAgentsObserver();
  const server = new MCPServerStdio({
    command: python,
    args: ['-u', resolve('python', 'tests', 'mcp_test_server.py')],
    name: 'local-test',
    customDataExtractor: observer.mcpErrorExtractor(),
  });
  let calls = 0;
  let receivedBothResults = false;
  const model: Model = {
    async getResponse(request: ModelRequest): Promise<ModelResponse> {
      if (calls++ === 0) {
        return {
          usage: new Usage(),
          output: ['private-query', 'trigger-failure'].map((query, index) => ({
            type: 'function_call' as const,
            name: 'inspect_page',
            callId: `call-${index}`,
            arguments: JSON.stringify({ query }),
          })),
        };
      }
      const input = JSON.stringify(request.input);
      receivedBothResults = input.includes('local-result:private-query') && input.includes('Error');
      return {
        usage: new Usage(),
        output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'completed' }] }],
      };
    },
    async *getStreamedResponse(): ReturnType<Model['getStreamedResponse']> {
      throw new Error('Streaming is not supported by this test model');
    },
  };
  const memory = memoryTracing();
  setTracingDisabled(false);
  setTraceProcessors([observer]);
  try {
    await server.connect();
    const agent = new Agent({ name: 'test-agent', model, mcpServers: [server], modelSettings: { parallelToolCalls: true } });
    const result = await observer.observe(() => run(agent, 'private-task'));
    assert.equal(result.finalOutput, 'completed');
    assert.equal(receivedBothResults, true);
    await memory.tracing.flush();
    const tools = byName(memory.spans(), 'tool.inspect_page');
    assert.equal(tools.length, 2);
    assert.equal(tools.filter((tool) => attr(tool, 'langfuse.observation.level') === 'ERROR').length, 1);
    assert.doesNotMatch(JSON.stringify(tools.map((tool) => tool.attributes)), /private-task|private-query|trigger-failure|private-tool-failure/);
  } finally {
    await server.close();
    setTraceProcessors([]);
    await memory.close();
  }
});

test('streamed SDK agent records MCP and usage after the stream completes', async () => {
  const python = process.env.OBS_TEST_PYTHON;
  assert.ok(python, 'Set OBS_TEST_PYTHON to a Python interpreter with the MCP SDK installed');
  const observer = new OpenAIAgentsObserver();
  const server = new MCPServerStdio({
    command: python,
    args: ['-u', resolve('python', 'tests', 'mcp_test_server.py')],
    name: 'local-test',
    customDataExtractor: observer.mcpErrorExtractor(),
  });
  const memory = memoryTracing();
  setTracingDisabled(false);
  setTraceProcessors([observer]);
  try {
    await server.connect();
    const model = new ScriptedModel();
    const agent = new Agent({ name: 'test-agent', model, mcpServers: [server] });
    const result = await observer.observe(async () => {
      const stream = await run(agent, 'private-task', { stream: true });
      for await (const _event of stream) {
        // Consume the complete stream before the observation ends.
      }
      await stream.completed;
      return stream;
    });
    assert.equal(result.finalOutput, 'completed');
    assert.equal(model.receivedToolResult, true);
    await memory.tracing.flush();
    const spans = memory.spans();
    assert.equal(byName(spans, 'tool.inspect_page').length, 1);
    assert.equal(byName(spans, 'openai.generation').length, 2);
    const root = byName(spans, 'openai-agents.run')[0]!;
    const usage = attr(root, 'langfuse.observation.metadata.usage') as { totalTokens: number };
    assert.equal(usage.totalTokens, 26);
    assert.doesNotMatch(JSON.stringify(spans.map((span) => span.attributes)), /private-task|private-query|local-result/);
  } finally {
    await server.close();
    setTraceProcessors([]);
    await memory.close();
  }
});

test('real MCP tool failure remains private and reaches the agent', async () => {
  const python = process.env.OBS_TEST_PYTHON;
  assert.ok(python, 'Set OBS_TEST_PYTHON to a Python interpreter with the MCP SDK installed');
  const observer = new OpenAIAgentsObserver();
  const server = new MCPServerStdio({
    command: python,
    args: ['-u', resolve('python', 'tests', 'mcp_test_server.py')],
    name: 'local-test',
    customDataExtractor: observer.mcpErrorExtractor(),
  });
  const memory = memoryTracing();
  setTracingDisabled(false);
  setTraceProcessors([observer]);
  try {
    await server.connect();
    const model = new ScriptedModel('trigger-failure');
    const agent = new Agent({ name: 'test-agent', model, mcpServers: [server] });
    const result = await observer.observe(() => run(agent, 'private-task'));
    assert.equal(result.finalOutput, 'completed');
    assert.equal(model.receivedToolResult, true);
    await memory.tracing.flush();
    const tool = byName(memory.spans(), 'tool.inspect_page')[0];
    assert.ok(tool);
    assert.equal(attr(tool, 'langfuse.observation.metadata.mcp'), true);
    assert.equal(attr(tool, 'langfuse.observation.level'), 'ERROR');
    assert.doesNotMatch(JSON.stringify(memory.spans().map((span) => span.attributes)), /private-task|trigger-failure|private-tool-failure/);
  } finally {
    await server.close();
    setTraceProcessors([]);
    await memory.close();
  }
});
