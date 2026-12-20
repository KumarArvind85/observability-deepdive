import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTraceProcessors, setTracingDisabled, withFunctionSpan, withGenerationSpan, withResponseSpan } from '@openai/agents';
import { OpenAIAgentsObserver } from '../src/openai-agents.js';
import { attr, byName, memoryTracing, parentId } from './helpers.js';

test('captures SDK model and MCP tool spans without recording content by default', async () => {
  const memory = memoryTracing();
  const observer = new OpenAIAgentsObserver();
  setTracingDisabled(false);
  setTraceProcessors([observer]);
  try {
    const result = await observer.observe(async () => {
      await withGenerationSpan(async (span) => {
        span.spanData.input = [{ text: 'private prompt' }];
        span.spanData.output = [{ text: 'private response' }];
        span.spanData.model = 'example-model';
        span.spanData.usage = { input_tokens: 100, output_tokens: 20 };
      });
      await withFunctionSpan(async (span) => {
        span.spanData.input = 'private arguments';
        span.spanData.output = 'private output';
        span.spanData.mcp_data = 'server details';
      }, { data: { name: 'browser_click' } });
      return 'done';
    });
    assert.equal(result, 'done');
    await memory.tracing.flush();
    const spans = memory.spans();
    const root = byName(spans, 'openai-agents.run')[0]!;
    const generation = byName(spans, 'openai.generation')[0]!;
    const tool = byName(spans, 'tool.browser_click')[0]!;
    assert.equal(attr(tool, 'langfuse.observation.metadata.mcp'), true);
    assert.equal(parentId(generation), root.spanContext().spanId);
    assert.equal(parentId(tool), root.spanContext().spanId);
    assert.deepEqual(attr(generation, 'langfuse.observation.usage_details'), { input: 100, output: 20, total: 120 });
    assert.equal(attr(tool, 'langfuse.observation.metadata.mcp'), true);
    assert.equal((attr(root, 'langfuse.observation.metadata.usage') as { totalTokens: number }).totalTokens, 120);
    assert.doesNotMatch(JSON.stringify(spans.map((s) => s.attributes)), /private prompt|private arguments|server details/);
  } finally {
    setTraceProcessors([]);
    await memory.close();
  }
});

test('fails explicitly when the observer is not registered', async () => {
  const memory = memoryTracing();
  const observer = new OpenAIAgentsObserver();
  setTracingDisabled(false);
  setTraceProcessors([]);
  try {
    await assert.rejects(observer.observe(async () => 'done'), /Register the OpenAI Agents observer/);
  } finally {
    await memory.close();
  }
});

test('captures Responses API usage when exposed and marks unavailable usage', async () => {
  const memory = memoryTracing();
  const observer = new OpenAIAgentsObserver();
  setTracingDisabled(false);
  setTraceProcessors([observer]);
  try {
    await observer.observe(async () => {
      await withResponseSpan(async (span) => {
        span.spanData._response = { model: 'response-model', usage: { input_tokens: 7, output_tokens: 2 } };
      });
      await withResponseSpan(async () => {});
    });
    await memory.tracing.flush();
    const root = byName(memory.spans(), 'openai-agents.run')[0]!;
    const usage = attr(root, 'langfuse.observation.metadata.usage') as { llmCalls: number; totalTokens: number; unreportedUsageCalls: number; callsWithCachedInputUsage: number };
    assert.deepEqual([usage.llmCalls, usage.totalTokens, usage.unreportedUsageCalls], [2, 9, 1]);
    assert.equal(usage.callsWithCachedInputUsage, 0);
  } finally {
    setTraceProcessors([]);
    await memory.close();
  }
});
