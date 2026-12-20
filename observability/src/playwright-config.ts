import { randomUUID } from 'node:crypto';

/** Call in the Playwright config so all workers and teardown share one run id. */
export function initializeObservabilityRun(): string {
  return (process.env.OBS_RUN_ID ??= process.env.GITHUB_RUN_ID ?? `local-${randomUUID()}`);
}
