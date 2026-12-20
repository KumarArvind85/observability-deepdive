import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgent } from '../src/agent.js';
import { initTracing } from '../src/instrumentation.js';
import {
  LocalTraceCollector,
  renderTraceReport,
  writeRunSummary,
  writeTraceReport,
  type SpanRecord,
} from '../src/local-report.js';
import { createDryRunExecutor, playwrightCliTools } from '../src/playwright-cli-tools.js';
import { createScriptedLlm } from '../src/scripted-llm.js';
import type { LlmClient } from '../src/types.js';
import { PLAYWRIGHT_CLI_SKILL_PATH, SCRIPT, TASK } from '../examples/playwright-cli-scenario.js';

async function collect(llm: LlmClient, task = TASK): Promise<{ spans: SpanRecord[]; error?: unknown }> {
  const collector = new LocalTraceCollector();
  const tracing = initTracing({ disableLangfuse: true, extraProcessors: [collector] });
  let traceId = '';
  let error: unknown;
  try {
    await runAgent({
      task,
      skillPath: PLAYWRIGHT_CLI_SKILL_PATH,
      llm,
      model: 'scripted-model',
      tools: (skill) => playwrightCliTools({ skill, exec: createDryRunExecutor() }),
      onTraceStart: (id) => (traceId = id),
      capture: { mode: 'full' },
    });
  } catch (e) {
    error = e;
  }
  await tracing.flush();
  const spans = collector.take(traceId);
  await tracing.shutdown();
  return { spans, error };
}

test('local report reconciles with provider usage and shows the per-call context split', async () => {
  const { spans } = await collect(createScriptedLlm(structuredClone(SCRIPT)));
  const report = renderTraceReport(spans, 'demo');
  const generations = spans.filter((s) => s.type === 'generation');

  assert.equal(report.status, 'ok');
  assert.equal(report.usage!.llmCalls, generations.length);
  assert.equal(report.usage!.inputTokens, generations.reduce((t, g) => t + g.usage!.input!, 0));
  assert.deepEqual(report.models, ['scripted-model']);
  assert.equal(report.skill, 'playwright-cli');

  // Each call row: the context parts add up to the provider-reported input tokens.
  const rows = report.markdown.split('\n').filter((l) => /^\| (#\d|↳)/.test(l));
  assert.equal(rows.length, generations.length);
  for (const row of rows) {
    const cells = row.split('|').slice(1, -1).map((c) => c.trim());
    const num = (s: string) => Number(s.replace(/,/g, ''));
    assert.equal(cells.slice(5).reduce((t, c) => t + num(c), 0), num(cells[1]!));
  }
  assert.match(report.markdown, /└─ llm\.call \(inside summarize_page_snapshot\)/);
  // The full context is in the span records, not only the summary.
  const first = generations[0]!.input as { messages: Array<{ content: string }> };
  assert.ok(first.messages.some((m) => m.content.includes('# Browser Automation with playwright-cli')));
});

test('a failed run (e.g. provider 429) still produces a report with what was spent', async () => {
  const failing: LlmClient = {
    async complete() {
      throw new Error('429 You have no credits remaining');
    },
  };
  const { spans, error } = await collect(failing);
  assert.ok(error);
  const report = renderTraceReport(spans);
  assert.equal(report.status, 'error');
  assert.match(report.markdown, /ERROR in .*429 You have no credits remaining/);
  assert.equal(report.usage!.llmCalls, 0);
});

test('reports missing provider usage without inventing token counts or a price', async () => {
  const llm: LlmClient = {
    async complete() {
      return { message: { role: 'assistant', content: 'done' }, finishReason: 'stop', model: 'scripted-example' };
    },
  };
  const { spans, error } = await collect(llm);
  assert.equal(error, undefined);
  const report = renderTraceReport(spans);
  assert.equal(report.usage?.unreportedUsageCalls, 1);
  assert.equal(report.usage?.unpricedCalls, 1);
  assert.match(report.markdown, /usage was unavailable for 1 call/);
  const generation = spans.find((s) => s.type === 'generation');
  assert.equal(generation?.usage, undefined);
  assert.equal(generation?.cost, undefined);
});

test('writes per-run files and a run summary across runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'obs-report-'));
  try {
    for (const title of ['first test', 'second test']) {
      const { spans } = await collect(createScriptedLlm(structuredClone(SCRIPT)));
      await writeTraceReport(dir, renderTraceReport(spans, title), spans);
    }
    const folders = (await readdir(dir)).sort();
    assert.equal(folders.length, 2);
    for (const f of folders) assert.deepEqual((await readdir(join(dir, f))).sort(), ['report.md', 'spans.jsonl', 'usage.json']);

    const jsonl = (await readFile(join(dir, folders[0]!, 'spans.jsonl'), 'utf8')).trim().split('\n');
    assert.ok(jsonl.every((l) => JSON.parse(l).traceId));

    const summary = await readFile((await writeRunSummary(dir))!, 'utf8');
    assert.match(summary, /2 agent run\(s\) · 10 LLM calls/);
    assert.match(summary, /\| first test\s+\|/);
    assert.match(summary, /\[report\]\(first-test-[0-9a-f]{8}\/report\.md\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
