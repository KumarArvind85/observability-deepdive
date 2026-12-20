import { resolve } from 'node:path';
import { createScriptedLlm } from '../../src/scripted-llm.js';
import { expect, test } from '../../src/playwright-fixture.js';

test('built-in agent reports a real Playwright browser interaction', async ({ agentRun, page }, testInfo) => {
  await page.setContent('<button>Run check</button><output id="result">waiting</output><script>document.querySelector("button").onclick = () => document.querySelector("#result").textContent = "completed";</script>');
  const llm = createScriptedLlm([
    { role: 'assistant', content: '', toolCalls: [{ id: 'click-1', name: 'click_button', arguments: {} }] },
    { role: 'assistant', content: 'Done' },
  ]);
  const result = await agentRun({
    task: 'Click the synthetic button',
    skillPath: resolve('examples', 'consumer', 'SKILL.md'),
    model: 'scripted-model',
    llm,
    tools: [{
      definition: { name: 'click_button', description: 'Click the test button', parameters: { type: 'object', properties: {} } },
      execute: async () => {
        await page.getByRole('button', { name: 'Run check' }).click();
        return await page.locator('#result').innerText();
      },
    }],
  });
  expect(result.stopReason).toBe('completed');
  await expect(page.locator('#result')).toHaveText('completed');
  const report = testInfo.attachments.find((attachment) => attachment.name === 'agent-report.md');
  const spans = testInfo.attachments.find((attachment) => attachment.name === 'agent-spans.jsonl');
  expect(report?.body?.toString()).toContain('tool.click_button');
  expect(spans?.body?.toString()).not.toContain('Click the synthetic button');
});
