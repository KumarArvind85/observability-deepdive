/**
 * Runs the agent under playwright-cli/SKILL.md and prints the token report.
 *
 *   npm run demo                 offline: scripted model + dry-run CLI
 *   npm run demo -- --live       real OpenAI model (OPENAI_API_KEY) + real playwright-cli
 *
 * Set LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY / LANGFUSE_BASE_URL to export to Langfuse.
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCliExecutor, createDryRunExecutor, playwrightCliTools } from '../src/playwright-cli-tools.js';
import { runAgent } from '../src/agent.js';
import { initTracing } from '../src/instrumentation.js';
import { LocalTraceCollector, renderTraceReport, runReportDir, writeTraceReport } from '../src/local-report.js';
import { createOpenAiClient } from '../src/openai-client.js';
import { createScriptedLlm } from '../src/scripted-llm.js';
import { PLAYWRIGHT_CLI_SKILL_PATH, SCRIPT, TASK } from './playwright-cli-scenario.js';

const live = process.argv.includes('--live');
const local = new LocalTraceCollector();
const tracing = initTracing({ extraProcessors: [local] });
process.env.OBS_REPORT_DIR ??= fileURLToPath(new URL('../reports', import.meta.url));
process.env.OBS_RUN_ID ??= 'local-demo';
let traceId: string | undefined;

try {
  const result = await runAgent({
    task: TASK,
    skillPath: PLAYWRIGHT_CLI_SKILL_PATH,
    llm: live ? await createOpenAiClient() : createScriptedLlm(SCRIPT),
    model: live ? (process.env.OPENAI_MODEL ?? 'gpt-4.1-mini') : 'scripted-model',
    nestedModel: live ? (process.env.OPENAI_NESTED_MODEL ?? 'gpt-4.1-mini') : 'scripted-small-model',
    tools: (skill) =>
      playwrightCliTools({ skill, exec: live ? createCliExecutor() : createDryRunExecutor() }),
    correlation: { runId: process.env.OBS_RUN_ID, testTitle: 'demo: open search dialog' },
    tags: ['demo', 'playwright-cli'],
    onTraceStart: (id) => (traceId = id),
  });

  console.log(`\nfinal answer : ${result.finalText}`);
  console.log(`trace id     : ${result.traceId}  (exported to Langfuse: ${tracing.exporting})`);
  console.log(`stop reason  : ${result.stopReason} after ${result.steps} agent steps`);

  const u = result.usage;
  console.log(`\nprovider-reported: ${u.llmCalls} LLM calls, in=${u.inputTokens} out=${u.outputTokens} total=${u.totalTokens}`);
  console.log(`cost             : $${u.costUsd.toFixed(6)}${u.unpricedCalls ? ` (+${u.unpricedCalls} unpriced calls)` : ''}`);
  console.log('\ninput tokens by context kind (agent-loop requests):');
  console.table(u.inputByKind);
  console.log('per skill:');
  console.table(u.bySkill);
  console.log('per tool (estimates scaled to provider totals):');
  console.table(
    Object.fromEntries(
      Object.entries(u.byTool).map(([name, t]) => [
        name,
        {
          calls: t.calls,
          definition: t.definitionTokensBilled,
          arguments: t.argumentTokens,
          resultFirstSent: t.resultTokensFirstSent,
          resultBilled: t.resultTokensBilled,
          nestedLlmTotal: t.nestedLlm.totalTokens,
          attributed: t.attributedTokens,
        },
      ]),
    ),
  );
} finally {
  await tracing.flush();
  const spans = traceId ? local.take(traceId) : [];
  const runDir = runReportDir();
  if (spans.length && runDir) {
    const dir = await writeTraceReport(runDir, renderTraceReport(spans), spans);
    console.log(`\nlocal report : ${join(dir, 'report.md')}`);
  }
  await tracing.shutdown();
}
