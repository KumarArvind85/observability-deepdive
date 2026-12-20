import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initializeObservabilityRun } from '../src/playwright-config.js';

test('initializes a shared run id without overriding explicit or CI ids', () => {
  const { OBS_RUN_ID, GITHUB_RUN_ID } = process.env;
  try {
    delete process.env.OBS_RUN_ID;
    delete process.env.GITHUB_RUN_ID;
    const generated = initializeObservabilityRun();
    assert.match(generated, /^local-[0-9a-f-]{36}$/);
    assert.equal(initializeObservabilityRun(), generated);

    delete process.env.OBS_RUN_ID;
    process.env.GITHUB_RUN_ID = 'ci-123';
    assert.equal(initializeObservabilityRun(), 'ci-123');
    process.env.OBS_RUN_ID = 'custom';
    assert.equal(initializeObservabilityRun(), 'custom');
  } finally {
    if (OBS_RUN_ID === undefined) delete process.env.OBS_RUN_ID;
    else process.env.OBS_RUN_ID = OBS_RUN_ID;
    if (GITHUB_RUN_ID === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = GITHUB_RUN_ID;
  }
});
