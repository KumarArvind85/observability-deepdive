import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
const stamp = () => {
  const d = new Date();
  const p = (v: number) => String(v).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

// Workers inherit these, so every worker can export to Langfuse. Real env vars win over .env.
if (existsSync(join(here, '.env'))) process.loadEnvFile(join(here, '.env'));
// Workers are forked after this runs; trusting the OS cert store lets them export through TLS-intercepting proxies.
if (!process.env.NODE_OPTIONS?.includes('--use-system-ca')) {
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, '--use-system-ca'].filter(Boolean).join(' ');
}
// One id for the whole run, shared by all workers: the Langfuse session and the local report folder.
process.env.OBS_RUN_ID ??= process.env.GITHUB_RUN_ID ?? `local-${stamp()}`;
if (process.env.OBS_REPORT_DIR !== 'off') process.env.OBS_REPORT_DIR ??= join(here, 'reports');

export default defineConfig({
  testDir: './examples',
  testMatch: '*.spec.ts',
  workers: 2,
  reporter: [['list'], ['html', { open: 'never' }]],
  globalTeardown: './src/playwright-global-teardown.ts',
});
