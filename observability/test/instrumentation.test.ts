import assert from 'node:assert/strict';
import { test } from 'node:test';
import { context, createContextKey } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { getLangfuseTracerProvider, setLangfuseTracerProvider } from '@langfuse/tracing';
import { initTracing } from '../src/instrumentation.js';

test('preserves an existing context manager and Langfuse provider', async () => {
  const manager = new AsyncLocalStorageContextManager().enable();
  assert.equal(context.setGlobalContextManager(manager), true);
  const previous = new NodeTracerProvider();
  setLangfuseTracerProvider(previous);
  const key = createContextKey('existing-context');
  try {
    const tracing = initTracing({ disableLangfuse: true });
    await tracing.shutdown();
    assert.equal(getLangfuseTracerProvider(), previous);
    await context.with(context.active().setValue(key, 'preserved'), async () => {
      await Promise.resolve();
      assert.equal(context.active().getValue(key), 'preserved');
    });
  } finally {
    setLangfuseTracerProvider(null);
    context.disable();
    manager.disable();
    await previous.shutdown();
  }
});
