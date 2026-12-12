import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runAgent } from '../src/agent.js';
import { priceCall } from '../src/pricing.js';
import { createDryRunExecutor, playwrightCliTools } from '../src/playwright-cli-tools.js';
import { createScriptedLlm } from '../src/scripted-llm.js';
import { PLAYWRIGHT_CLI_SKILL_PATH, SCRIPT, TASK } from '../examples/playwright-cli-scenario.js';
import { attr, byName, memoryTracing } from './helpers.js';

const run = (model: string, pricing?: Parameters<typeof runAgent>[0]['pricing']) =>
  runAgent({
    task: TASK,
    skillPath: PLAYWRIGHT_CLI_SKILL_PATH,
    llm: createScriptedLlm(structuredClone(SCRIPT)),
    model,
    nestedModel: model,
    pricing,
    tools: (skill) => playwrightCliTools({ skill, exec: createDryRunExecutor() }),
  });

test('priceCall splits cached input tokens and ignores unlisted models', () => {
  const rules = [{ match: 'm', inputPerMillion: 1, outputPerMillion: 2, cachedInputPerMillion: 0.5 }];
  const usage = { inputTokens: 1_000_000, outputTokens: 500_000, totalTokens: 1_500_000, cachedInputTokens: 400_000 };
  const cost = priceCall('m', usage, rules)!;
  assert.ok(Math.abs(cost.input - 0.8) < 1e-9);
  assert.ok(Math.abs(cost.output - 1) < 1e-9);
  assert.equal(priceCall('gpt-4.1-mini', usage, rules), undefined);
});

test('scripted models get costDetails on every generation and a run total', async () => {
  const m = memoryTracing();
  const result = await run('scripted-model');
  await m.tracing.flush();

  const generations = byName(m.spans(), /^llm\.call/);
  assert.equal(generations.length, 5);
  let sum = 0;
  for (const g of generations) {
    const usage = attr(g, 'langfuse.observation.usage_details') as { input: number; output: number };
    const cost = attr(g, 'langfuse.observation.cost_details') as { input: number; output: number; total: number };
    assert.ok(Math.abs(cost.input - (usage.input * 0.4) / 1e6) < 1e-12);
    assert.ok(Math.abs(cost.output - (usage.output * 1.6) / 1e6) < 1e-12);
    sum += cost.total;
  }
  assert.ok(result.usage.costUsd > 0);
  assert.ok(Math.abs(result.usage.costUsd - sum) < 1e-12);
  await m.close();
});

test('known real models send no costDetails (Langfuse prices them) but get a local reference cost', async () => {
  const m = memoryTracing();
  const result = await run('gpt-4.1-mini');
  await m.tracing.flush();
  for (const g of byName(m.spans(), /^llm\.call/)) {
    assert.equal(attr(g, 'langfuse.observation.cost_details'), undefined);
    assert.equal((attr(g, 'langfuse.observation.metadata.localCost') as { source: string }).source, 'reference');
  }
  const expected = (result.usage.inputTokens * 0.4 + result.usage.outputTokens * 1.6) / 1e6;
  assert.ok(Math.abs(result.usage.costUsd - expected) < 1e-9);
  assert.equal(result.usage.unpricedCalls, 0);
  await m.close();
});

test('unknown models are counted as unpriced', async () => {
  const m = memoryTracing();
  const result = await run('my-private-model');
  await m.tracing.flush();
  assert.equal(result.usage.costUsd, 0);
  assert.equal(result.usage.unpricedCalls, 5);
  await m.close();
});

test('a custom price table overrides the defaults', async () => {
  const m = memoryTracing();
  const result = await run('scripted-model', [{ match: 'scripted-model', inputPerMillion: 10, outputPerMillion: 20 }]);
  await m.tracing.flush();
  const expected = (result.usage.inputTokens * 10 + result.usage.outputTokens * 20) / 1e6;
  assert.ok(Math.abs(result.usage.costUsd - expected) < 1e-9);
  await m.close();
});
