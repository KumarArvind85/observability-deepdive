import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { DynamicTool } from '@langchain/core/tools';
import { Graph, START, END } from '@langchain/langgraph';
import { LangChainObserver } from '../../src/langchain.js';
import { expect, test } from '../../src/playwright-fixture.js';

test('LangGraph attaches model and tool observations to the Playwright report', async ({ observeLangChain }, testInfo) => {
  const model = fakeModel().respond(new AIMessage({
    content: 'private-output',
    usage_metadata: { input_tokens: 8, output_tokens: 2, total_tokens: 10 },
  }));
  const tool = new DynamicTool({ name: 'inspect_page', description: 'Inspect', func: async () => 'private-result' });
  const graph = new Graph()
    .addNode('agent', async (input: string, config) => (await model.invoke(await tool.invoke(input, config), config)).content)
    .addEdge(START, 'agent')
    .addEdge('agent', END)
    .compile();
  await observeLangChain(new LangChainObserver(), (handler) => graph.invoke('private-input', { callbacks: [handler] }));
  const report = testInfo.attachments.find((item) => item.name === 'langchain-report.md');
  const spans = testInfo.attachments.find((item) => item.name === 'langchain-spans.jsonl');
  expect(report?.body?.toString()).toContain('tool.inspect_page');
  expect(report?.body?.toString()).toContain('10');
  expect(spans?.body?.toString()).not.toMatch(/private-input|private-result|private-output/);
});
