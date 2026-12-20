import { setTraceProcessors, setTracingDisabled, withFunctionSpan, withGenerationSpan } from '@openai/agents';
import { OpenAIAgentsObserver } from '../src/openai-agents.js';
import { expect, test } from '../src/playwright-fixture.js';

const observer = new OpenAIAgentsObserver();
setTracingDisabled(false);
setTraceProcessors([observer]);

test('reports OpenAI Agents SDK observations', async ({ observeOpenAIAgents }) => {
  const result = await observeOpenAIAgents(observer, async () => {
    await withGenerationSpan(async (span) => {
      span.spanData.model = 'offline-model';
      span.spanData.usage = { input_tokens: 100, output_tokens: 20 };
    });
    await withFunctionSpan(async (span) => {
      span.spanData.mcp_data = 'offline MCP metadata';
    }, { data: { name: 'browser_click' } });
    return 'done';
  });
  expect(result).toBe('done');
});
