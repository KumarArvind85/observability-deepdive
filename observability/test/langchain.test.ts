import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { DynamicTool } from '@langchain/core/tools';
import { FakeListChatModel, FakeRetriever } from '@langchain/core/utils/testing';
import { Document } from '@langchain/core/documents';
import { Graph, START, END } from '@langchain/langgraph';
import { LangChainObserver } from '../src/langchain.js';
import { LocalTraceCollector, renderTraceReport } from '../src/local-report.js';
import { initTracing } from '../src/instrumentation.js';

function graph(fail = false) {
  const tool = new DynamicTool({
    name: 'inspect_page',
    description: 'Inspect a page',
    func: async () => {
      if (fail) throw new Error('private-tool-error');
      return 'private-tool-output';
    },
  });
  const model = fakeModel().respond(new AIMessage({
    content: 'private-model-output',
    usage_metadata: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
  }));
  return new Graph()
    .addNode('agent', async (input: string, config) => {
      const value = await tool.invoke(input, config);
      return (await model.invoke(value, config)).content;
    })
    .addEdge(START, 'agent')
    .addEdge('agent', END)
    .compile();
}

test('real LangGraph callbacks capture nested tool and model usage without private content', async () => {
  const collector = new LocalTraceCollector();
  const tracing = initTracing({ disableLangfuse: true, extraProcessors: [collector] });
  let traceId = '';
  try {
    const result = await new LangChainObserver().observe(
      (handler) => graph().invoke('private-task', { callbacks: [handler] }),
      { onTraceStart: (id) => { traceId = id; } },
    );
    assert.equal(result, 'private-model-output');
    await tracing.flush();
    const spans = collector.take(traceId);
    const root = spans.find((s) => s.name === 'langchain.run')!;
    const tool = spans.find((s) => s.name === 'tool.inspect_page')!;
    const generation = spans.find((s) => s.name === 'langchain.generation')!;
    assert.ok(root && tool && generation);
    assert.notEqual(tool.parentSpanId, root.spanId);
    assert.ok(spans.some((span) => span.spanId === tool.parentSpanId));
    assert.deepEqual(generation.usage, { input: 10, output: 3, total: 13 });
    assert.match(renderTraceReport(spans).markdown, /inspect_page/);
    assert.doesNotMatch(JSON.stringify(spans), /private-task|private-tool-output|private-model-output/);
  } finally {
    await tracing.shutdown();
  }
});

test('tool errors are recorded and the original error propagates', async () => {
  const collector = new LocalTraceCollector();
  const tracing = initTracing({ disableLangfuse: true, extraProcessors: [collector] });
  let traceId = '';
  try {
    await assert.rejects(new LangChainObserver().observe(
      (handler) => graph(true).invoke('private-task', { callbacks: [handler] }),
      { onTraceStart: (id) => { traceId = id; } },
    ), /private-tool-error/);
    const spans = collector.take(traceId);
    assert.equal(spans.find((s) => s.name === 'tool.inspect_page')?.level, 'ERROR');
    assert.doesNotMatch(JSON.stringify(spans), /private-tool-error|private-task/);
  } finally {
    await tracing.shutdown();
  }
});

test('requires the callback handler to be attached', async () => {
  const tracing = initTracing({ disableLangfuse: true });
  try {
    await assert.rejects(new LangChainObserver().observe(async () => 'done'), /No LangChain callbacks observed/);
  } finally {
    await tracing.shutdown();
  }
});

test('parallel runs and streamed graph results remain isolated', async () => {
  const collector = new LocalTraceCollector();
  const tracing = initTracing({ disableLangfuse: true, extraProcessors: [collector] });
  const observer = new LangChainObserver();
  const ids: string[] = [];
  try {
    const results = await Promise.all([0, 1].map(() => observer.observe(async (handler) => {
      const stream = await graph().stream('private-stream', { callbacks: [handler] });
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      return chunks;
    }, { onTraceStart: (id) => { ids.push(id); } })));
    assert.equal(results.length, 2);
    assert.notEqual(ids[0], ids[1]);
    for (const id of ids) {
      const spans = collector.take(id);
      assert.equal(spans.filter((s) => s.name === 'tool.inspect_page').length, 1);
      assert.equal(spans.filter((s) => s.name === 'langchain.generation').length, 1);
      assert.doesNotMatch(JSON.stringify(spans), /private-stream|private-tool-output|private-model-output/);
    }
  } finally {
    await tracing.shutdown();
  }
});

test('unreported provider usage is not reported as zero', async () => {
  const collector = new LocalTraceCollector();
  const tracing = initTracing({ disableLangfuse: true, extraProcessors: [collector] });
  let traceId = '';
  try {
    const model = fakeModel().respond(new AIMessage('private-output'));
    await new LangChainObserver().observe(
      (handler) => model.invoke('private-input', { callbacks: [handler] }),
      { onTraceStart: (id) => { traceId = id; } },
    );
    const spans = collector.take(traceId);
    const report = renderTraceReport(spans);
    assert.equal(report.usage?.unreportedUsageCalls, 1);
    assert.equal(spans.find((s) => s.name === 'langchain.generation')?.usage, undefined);
  } finally {
    await tracing.shutdown();
  }
});

test('captures retriever and streamed model callbacks', async () => {
  const collector = new LocalTraceCollector();
  const tracing = initTracing({ disableLangfuse: true, extraProcessors: [collector] });
  let traceId = '';
  try {
    await new LangChainObserver().observe(async (handler) => {
      const callbacks = [handler];
      const retriever = new FakeRetriever({ output: [new Document({ pageContent: 'private-document' })] });
      await retriever.invoke('private-query', { callbacks });
      const model = new FakeListChatModel({ responses: ['private-streamed-answer'] });
      const stream = await model.stream('private-prompt', { callbacks });
      for await (const _chunk of stream) { /* consume the complete model stream */ }
    }, { onTraceStart: (id) => { traceId = id; } });
    const spans = collector.take(traceId);
    assert.ok(spans.some((s) => s.name.startsWith('retriever.')));
    assert.ok(spans.some((s) => s.name === 'langchain.generation'));
    assert.doesNotMatch(JSON.stringify(spans), /private-document|private-query|private-prompt|private-streamed-answer/);
  } finally {
    await tracing.shutdown();
  }
});
