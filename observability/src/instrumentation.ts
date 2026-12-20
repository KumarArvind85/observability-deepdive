import { LangfuseSpanProcessor } from '@langfuse/otel';
import { getLangfuseTracerProvider, setLangfuseTracerProvider } from '@langfuse/tracing';
import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import type { SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { redactDeep } from './redact.js';

export interface TracingOptions {
  /** Defaults to LANGFUSE_TRACING_ENVIRONMENT or "development". */
  environment?: string;
  /** Git SHA / build id; shows up as the Langfuse release. */
  release?: string;
  /** Extra span processors, e.g. an in-memory exporter in tests. */
  extraProcessors?: SpanProcessor[];
  /** Force-disable the Langfuse exporter even when keys are set. */
  disableLangfuse?: boolean;
}

export interface Tracing {
  /** True when spans are being sent to Langfuse. */
  exporting: boolean;
  /** Send buffered spans now. Call at the end of each test / job. */
  flush(): Promise<void>;
  /** Flush and stop. Call before the process exits or spans are lost. */
  shutdown(): Promise<void>;
}

/**
 * Starts tracing for this process. Call once per process that makes model
 * calls (each Playwright worker is its own process). Uses a private tracer
 * provider (not registered globally), plus the async context manager that
 * parent/child spans need.
 */
export function initTracing(options: TracingOptions = {}): Tracing {
  const hasKeys = Boolean(process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY);
  const exporting = hasKeys && !options.disableLangfuse;

  const processors: SpanProcessor[] = [];
  if (exporting) {
    processors.push(
      new LangfuseSpanProcessor({
        environment: options.environment ?? process.env.LANGFUSE_TRACING_ENVIRONMENT ?? 'development',
        release: options.release ?? process.env.LANGFUSE_RELEASE,
        // Defense in depth: capture() already redacts, this catches anything attached by other code.
        mask: ({ data }) => redactDeep(data),
      }),
    );
  } else if (!options.extraProcessors?.length) {
    console.warn('[observability] LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY not set: traces are not exported.');
  }

  const provider = new NodeTracerProvider({ spanProcessors: [...processors, ...(options.extraProcessors ?? [])] });
  const previousProvider = getLangfuseTracerProvider();
  setLangfuseTracerProvider(provider);

  // Without a context manager the active span is never propagated and every span becomes its own trace.
  const contextManager = new AsyncLocalStorageContextManager().enable();
  const ownsContextManager = context.setGlobalContextManager(contextManager);

  return {
    exporting,
    flush: () => provider.forceFlush(),
    shutdown: async () => {
      try {
        await provider.shutdown();
      } finally {
        if (getLangfuseTracerProvider() === provider) setLangfuseTracerProvider(previousProvider);
        if (ownsContextManager) context.disable();
        contextManager.disable();
      }
    },
  };
}
