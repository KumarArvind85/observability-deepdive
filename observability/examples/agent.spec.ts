import { createCliExecutor, createDryRunExecutor, playwrightCliTools } from '../src/playwright-cli-tools.js';
import { expect, test } from '../src/playwright-fixture.js';
import { createOpenAiClient } from '../src/openai-client.js';
import { createScriptedLlm } from '../src/scripted-llm.js';
import { skillGuideTool } from '../src/skill.js';
import { PLAYWRIGHT_CLI_SKILL_PATH, SCRIPT, TASK } from './playwright-cli-scenario.js';
import { skillPath } from './skills.js';

const CORE_SKILL_PATH = skillPath('core');

// Live tests call a real model and a real browser (cost + network), so they are opt-in:
// OBS_LIVE=1 and OPENAI_API_KEY set.
const live = process.env.OBS_LIVE === '1' && Boolean(process.env.OPENAI_API_KEY);
const model = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini';

test.describe('offline (scripted model, dry-run CLI)', () => {
  test('opens the search dialog', async ({ agentRun }) => {
    const result = await agentRun({
      task: TASK,
      skillPath: PLAYWRIGHT_CLI_SKILL_PATH,
      llm: createScriptedLlm(structuredClone(SCRIPT)),
      model: 'scripted-model',
      tools: (skill) => playwrightCliTools({ skill, exec: createDryRunExecutor() }),
    });

    expect(result.stopReason).toBe('completed');
    expect(result.finalText).toContain('e7');
    expect(result.usage.totalTokens).toBeLessThan(40_000);
  });
});

test.describe('',() =>{})

test.describe('live (real OpenAI model)', () => {
  test.skip(!live, 'set OBS_LIVE=1 and OPENAI_API_KEY to run');
  test.describe.configure({ mode: 'serial' });

  test.afterAll(async () => {
    await createCliExecutor()(['close-all']);
  });

  test('playwright-cli skill drives a real browser', async ({ agentRun }) => {
    test.setTimeout(180_000);
    const result = await agentRun({
      task: TASK,
      skillPath: PLAYWRIGHT_CLI_SKILL_PATH,
      llm: await createOpenAiClient(),
      model,
      maxSteps: 12,
      tags: ['live', 'playwright-cli'],
      tools: (skill) => playwrightCliTools({ skill, exec: createCliExecutor() }),
    });

    expect(result.stopReason).toBe('completed');
    expect(result.usage.byTool.playwright_cli?.calls ?? 0).toBeGreaterThan(0);
    // Token budget as a regression guard: raise deliberately if the skill grows on purpose.
    expect(result.usage.totalTokens).toBeLessThan(120_000);
  });

  test('core skill answers from its guides', async ({ agentRun }) => {
    test.setTimeout(120_000);
    const result = await agentRun({
      task:
        'Which locator should I use for a "Submit" button in a Playwright test? ' +
        'Read the relevant guide first, then answer in two sentences.',
      skillPath: CORE_SKILL_PATH,
      llm: await createOpenAiClient(),
      model,
      maxSteps: 6,
      tags: ['live', 'core'],
      tools: (skill) => [skillGuideTool(skill)],
    });

    expect(result.stopReason).toBe('completed');
    expect(result.finalText.toLowerCase()).toContain('getbyrole');
    expect(result.usage.bySkill['playwright-core']?.requestsIncluded).toBeGreaterThan(0);
    expect(result.usage.totalTokens).toBeLessThan(60_000);
  });
});
