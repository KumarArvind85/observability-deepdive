import { createRequire } from 'node:module';
import { join } from 'path';
import { defineConfig } from '@playwright/test';
import { initializeObservabilityRun } from 'playwright-skill-observability/playwright-config';

initializeObservabilityRun();
const require = createRequire(join(process.cwd(), 'package.json'));

export default defineConfig({
  testMatch: '*.test.ts',
  reporter: [['list'], ['html', { open: 'never' }]],
  globalTeardown: require.resolve('playwright-skill-observability/playwright-global-teardown'),
});
