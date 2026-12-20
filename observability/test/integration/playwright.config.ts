import { defineConfig } from '@playwright/test';
import { initializeObservabilityRun } from '../../src/playwright-config.js';

initializeObservabilityRun();

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  reporter: [['list'], ['html', { open: 'never' }]],
});
