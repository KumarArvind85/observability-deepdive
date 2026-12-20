import { join } from 'node:path';
import { createScriptedLlm } from 'playwright-skill-observability';
import { expect, test } from 'playwright-skill-observability/playwright';

test('reports an agent run', async ({ agentRun }) => {
  const result = await agentRun({
    task: 'Explain how you would test a login form.',
    skillPath: join(process.cwd(), 'SKILL.md'),
    llm: createScriptedLlm([{ role: 'assistant', content: 'Test valid and invalid login attempts.' }]),
    model: 'scripted-example',
    tools: [],
  });

  expect(result.stopReason).toBe('completed');
  expect(result.usage.totalTokens).toBeGreaterThan(0);
});
