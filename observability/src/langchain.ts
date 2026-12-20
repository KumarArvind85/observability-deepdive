import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { Serialized } from '@langchain/core/load/serializable';
import type { LLMResult } from '@langchain/core/outputs';
import { LangfuseGeneration, LangfuseSpan, LangfuseTool, propagateAttributes, startActiveObservation, startObservation } from '@langfuse/tracing';
import { UsageLedger } from './ledger.js';
import { capture, captureError, defaultCapturePolicy, redactString, type CapturePolicy } from './redact.js';
import type { LlmUsage } from './types.js';

type Observation = LangfuseSpan | LangfuseTool | LangfuseGeneration;

function usageFromResult(result: LLMResult): LlmUsage | undefined {
  const first = result.generations.length === 1 && result.generations[0]?.length === 1
    ? result.generations[0][0]
    : undefined;
  const message = first && 'message' in first ? first.message : undefined;
  const metadata = message && typeof message === 'object' && 'usage_metadata' in message
    ? message.usage_metadata : undefined;
  const provider = result.llmOutput?.tokenUsage as unknown;
  const data = metadata && typeof metadata === 'object' ? metadata : provider;
  if (!data || typeof data !== 'object') return undefined;
  const value = data as Record<string, unknown>;
  const input = value.input_tokens ?? value.promptTokens;
  const output = value.output_tokens ?? value.completionTokens;
  if (typeof input !== 'number' || typeof output !== 'number' ||
      !Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0) return undefined;
  return { inputTokens: input, outputTokens: output, totalTokens: input + output };
}

class LangChainHandler extends BaseCallbackHandler {
  name = 'playwright-agent-observability';
  readonly ledger = new UsageLedger();
  readonly spans = new Map<string, Observation>();
  readonly open = new Set<string>();
  seen = 0;

  constructor(private readonly root: Observation, private readonly policy: CapturePolicy) {
    super({ _awaitHandler: true, raiseError: true });
  }

  private start(type: 'span' | 'tool' | 'generation', name: string, input: unknown, runId: string, parentRunId?: string, model?: string): void {
    if (this.spans.has(runId)) throw new Error('Duplicate LangChain callback run ID');
    const parent = (parentRunId && this.spans.get(parentRunId)) || this.root;
    const safeName = redactString(name).slice(0, 200);
    const attributes = {
      input: capture(this.policy, input),
      metadata: { sdkType: type, ...(parentRunId && !this.spans.has(parentRunId) && { parentNotObserved: true }) },
      ...(model && { model: redactString(model).slice(0, 200) }),
    };
    const options = { parentSpanContext: parent.otelSpan.spanContext() };
    const span = type === 'generation'
      ? startObservation(safeName, attributes, { ...options, asType: 'generation' })
      : type === 'tool'
        ? startObservation(safeName, attributes, { ...options, asType: 'tool' })
        : startObservation(safeName, attributes, { ...options, asType: 'span' });
    this.spans.set(runId, span);
    this.open.add(runId);
    this.seen++;
  }

  private end(runId: string, output: unknown, error?: unknown, usage?: LlmUsage): void {
    const span = this.spans.get(runId);
    if (!span || !this.open.has(runId)) throw new Error('LangChain callback ended without an open span');
    if (span instanceof LangfuseGeneration) {
      this.ledger.record({ step: 0, model: 'unknown', usage, input: [], output: [] });
      span.update({
        ...(usage && { usageDetails: { input: usage.inputTokens, output: usage.outputTokens, total: usage.totalTokens } }),
      });
    }
    span.update({
      output: capture(this.policy, output),
      ...(error !== undefined && {
        level: 'ERROR' as const,
        statusMessage: captureError(this.policy, error instanceof Error ? error.message : String(error)),
      }),
    });
    span.end();
    this.open.delete(runId);
  }

  handleChainStart(_chain: Serialized, inputs: Record<string, unknown>, runId: string, parentRunId?: string, _tags?: string[], _metadata?: Record<string, unknown>, _runType?: string, runName?: string): void {
    this.start('span', `chain.${runName ?? 'run'}`, inputs, runId, parentRunId);
  }
  handleChainEnd(output: Record<string, unknown>, runId: string): void { this.end(runId, output); }
  handleChainError(error: unknown, runId: string): void { this.end(runId, undefined, error); }

  handleToolStart(tool: Serialized, input: string, runId: string, parentRunId?: string, _tags?: string[], _metadata?: Record<string, unknown>, runName?: string): void {
    this.start('tool', `tool.${runName ?? tool.id.at(-1) ?? 'run'}`, input, runId, parentRunId);
  }
  handleToolEnd(output: unknown, runId: string): void { this.end(runId, output); }
  handleToolError(error: unknown, runId: string): void { this.end(runId, undefined, error); }

  handleRetrieverStart(retriever: Serialized, query: string, runId: string, parentRunId?: string, _tags?: string[], _metadata?: Record<string, unknown>, runName?: string): void {
    this.start('span', `retriever.${runName ?? retriever.id.at(-1) ?? 'run'}`, query, runId, parentRunId);
  }
  handleRetrieverEnd(output: unknown[], runId: string): void { this.end(runId, output); }
  handleRetrieverError(error: unknown, runId: string): void { this.end(runId, undefined, error); }

  handleLLMStart(_llm: Serialized, prompts: string[], runId: string, parentRunId?: string, _extra?: Record<string, unknown>, _tags?: string[], metadata?: Record<string, unknown>): void {
    const model = typeof metadata?.ls_model_name === 'string' ? metadata.ls_model_name : undefined;
    this.start('generation', 'langchain.generation', prompts, runId, parentRunId, model);
  }
  handleLLMEnd(output: LLMResult, runId: string): void { this.end(runId, output.generations, undefined, usageFromResult(output)); }
  handleLLMError(error: unknown, runId: string): void { this.end(runId, undefined, error); }

  closeOpen(): void {
    for (const id of this.open) this.end(id, undefined, new Error('LangChain run ended before callback completion'));
  }
}

export class LangChainObserver {
  async observe<T>(
    fn: (handler: BaseCallbackHandler) => Promise<T>,
    options: { name?: string; capture?: Partial<CapturePolicy>; onTraceStart?: (id: string) => void; sessionId?: string; metadata?: Record<string, string | number> } = {},
  ): Promise<T> {
    const policy = { ...defaultCapturePolicy(), ...options.capture };
    const result = await propagateAttributes({ sessionId: options.sessionId, metadata: options.metadata }, () =>
      startActiveObservation(options.name ?? 'langchain.run', async (root) => {
        const handler = new LangChainHandler(root, policy);
        options.onTraceStart?.(root.traceId);
        try {
          const value = await fn(handler);
          if (!handler.seen) throw new Error('No LangChain callbacks observed; pass the handler in the runnable config');
          if (handler.open.size) throw new Error('LangChain callbacks are still running; await completion before leaving the observation');
          return { ok: true as const, value };
        } catch (error) {
          root.update({ level: 'ERROR', statusMessage: captureError(policy, error instanceof Error ? error.message : String(error)) });
          return { ok: false as const, error };
        } finally {
          handler.closeOpen();
          root.update({ metadata: { usage: handler.ledger.summary() } });
        }
      }, { asType: 'span' }));
    if (!result.ok) throw result.error;
    return result.value;
  }
}
