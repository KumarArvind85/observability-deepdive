import { InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { initTracing } from '../src/instrumentation.js';

/** Starts tracing into memory only (never Langfuse), so tests run offline. */
export function memoryTracing() {
  const exporter = new InMemorySpanExporter();
  const tracing = initTracing({ disableLangfuse: true, extraProcessors: [new SimpleSpanProcessor(exporter)] });
  return {
    tracing,
    spans: () => exporter.getFinishedSpans(),
    close: () => tracing.shutdown(),
  };
}

export const attr = (span: ReadableSpan, key: string): unknown => {
  const raw = span.attributes[key];
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

export const parentId = (span: ReadableSpan): string | undefined =>
  (span as unknown as { parentSpanContext?: { spanId: string } }).parentSpanContext?.spanId;

export const byName = (spans: ReadableSpan[], name: string | RegExp) =>
  spans.filter((s) => (typeof name === 'string' ? s.name === name : name.test(s.name)));
