import { writeRunSummary, runReportDir } from './local-report.js';

/** Builds reports/<runId>/summary.md after all workers are done. */
export default async function globalTeardown(): Promise<void> {
  const dir = runReportDir();
  if (!dir) return;
  const summary = await writeRunSummary(dir);
  if (summary) console.log(`\n[observability] token report: ${summary}`);
}
