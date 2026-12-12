import { randomUUID } from 'node:crypto';
import { test as base } from '@playwright/test';
import { runAgent, type AgentResult, type AgentRunOptions } from './agent.js';
import { initTracing, type Tracing } from './instrumentation.js';
import {
  LocalTraceCollector,
  renderTraceReport,
  runReportDir,
  toJsonl,
  writeTraceReport,
} from './local-report.js';

// playwright.config.ts sets OBS_RUN_ID before workers start, so all workers share it.
// The fallback only applies when the fixture is used with a config that doesn't.
process.env.OBS_RUN_ID ??= process.env.GITHUB_RUN_ID ?? `local-${randomUUID().slice(0, 8)}`;

type AgentRunner = (options: Omit<AgentRunOptions, 'correlation' | 'onTraceStart'>) => Promise<AgentResult>;

/**
 * Drop-in `test` for specs that drive an agent.
 *
 * - `tracing` (worker, auto): starts tracing once per worker (Langfuse when keys are
 *   set, plus a local collector) and shuts it down with the worker.
 * - `agentRun`: runs an agent with the test's identity on the trace. Afterwards, even
 *   when the run fails, it attaches the token/cost report to the test (Playwright HTML
 *   report) and writes report.md / usage.json / spans.jsonl under reports/<runId>/.
 *
 * OBS_RUN_ID groups one run: it is the Langfuse session and the local report folder.
 * OBS_REPORT_DIR changes the report root (default "reports"); "off" disables the files.
 */
export const test = base.extend<{ agentRun: AgentRunner }, { tracing: Tracing; localTraces: LocalTraceCollector }>({
  localTraces: [async ({}, use) => use(new LocalTraceCollector()), { scope: 'worker' }],

  tracing: [
    async ({ localTraces }, use) => {
      const tracing = initTracing({ release: process.env.GITHUB_SHA, extraProcessors: [localTraces] });
      await use(tracing);
      await tracing.shutdown();
    },
    { scope: 'worker', auto: true },
  ],

  agentRun: async ({ tracing, localTraces }, use, testInfo) => {
    let runs = 0;
    await use(async (options) => {
      const index = ++runs;
      let traceId: string | undefined;
      const testTitle = testInfo.titlePath.slice(1).join(' > ');
      try {
        const result = await runAgent({
          ...options,
          tags: ['playwright-test', ...(options.tags ?? [])],
          onTraceStart: (id) => (traceId = id),
          correlation: {
            runId: process.env.OBS_RUN_ID,
            testId: testInfo.testId,
            testTitle,
            file: testInfo.file.split(/[\\/]/).slice(-2).join('/'),
            project: testInfo.project.name,
            retry: testInfo.retry,
            workerIndex: testInfo.workerIndex,
          },
        });
        testInfo.annotations.push({ type: 'langfuse-trace', description: result.traceId });
        return result;
      } finally {
        await tracing.flush();
        const spans = traceId ? localTraces.take(traceId) : [];
        if (spans.length) {
          const suffix = [testInfo.retry ? `retry ${testInfo.retry}` : '', runs > 1 ? `run ${index}` : '']
            .filter(Boolean)
            .join(', ');
          const report = renderTraceReport(spans, suffix ? `${testTitle} (${suffix})` : testTitle);
          const name = runs > 1 ? `agent-${index}` : 'agent';
          const { markdown, ...summary } = report;
          await testInfo.attach(`${name}-report.md`, { body: markdown, contentType: 'text/markdown' });
          await testInfo.attach(`${name}-usage.json`, { body: JSON.stringify(summary, null, 2), contentType: 'application/json' });
          await testInfo.attach(`${name}-spans.jsonl`, { body: toJsonl(spans), contentType: 'application/x-ndjson' });

          const runDir = runReportDir();
          if (runDir) {
            const dir = await writeTraceReport(runDir, report, spans);
            testInfo.annotations.push({ type: 'agent-report', description: `${dir}/report.md` });
          }
        }
      }
    });
  },
});

export { expect } from '@playwright/test';
