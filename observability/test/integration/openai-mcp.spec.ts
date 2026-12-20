import { resolve } from 'node:path';
import { Agent, MCPServerStdio, run, setTraceProcessors, setTracingDisabled } from '@openai/agents';
import { OpenAIAgentsObserver } from '../../src/openai-agents.js';
import { expect, test } from '../../src/playwright-fixture.js';
import { ScriptedModel } from './scripted-model.js';

const observer = new OpenAIAgentsObserver();
setTracingDisabled(false);
setTraceProcessors([observer]);

for (const failing of [false, true]) {
test(`real SDK agent reports a local MCP ${failing ? 'failure' : 'success'}`, async ({ observeOpenAIAgents }, testInfo) => {
  const python = process.env.OBS_TEST_PYTHON;
  if (!python) throw new Error('Set OBS_TEST_PYTHON to a Python interpreter with the MCP SDK installed');
  const server = new MCPServerStdio({
    command: python,
    args: ['-u', resolve('python', 'tests', 'mcp_test_server.py')],
    name: 'local-test',
    customDataExtractor: observer.mcpErrorExtractor(),
  });
  try {
    await server.connect();
    const model = new ScriptedModel(failing ? 'trigger-failure' : undefined);
    const agent = new Agent({ name: 'test-agent', model, mcpServers: [server] });
    const result = await observeOpenAIAgents(observer, () => run(agent, 'private-task'));
    expect(result.finalOutput).toBe('completed');
    expect(model.receivedToolResult).toBe(true);
    const report = testInfo.attachments.find((attachment) => attachment.name === 'openai-agent-report.md');
    const spans = testInfo.attachments.find((attachment) => attachment.name === 'openai-agent-spans.jsonl');
    expect(report?.body?.toString()).toContain('tool.inspect_page');
    expect(report?.body?.toString()).toContain('MCP');
    if (failing) expect(report?.body?.toString()).toContain('ERROR in tool.inspect_page');
    else expect(report?.body?.toString()).not.toContain('ERROR in tool.inspect_page');
    expect(spans?.body?.toString()).not.toMatch(/private-task|private-query|trigger-failure|private-tool-failure|local-result/);
  } finally {
    await server.close();
  }
});
}
