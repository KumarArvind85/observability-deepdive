import { getGlobalTraceProvider, getCurrentSpan, getCurrentTrace, withTrace, type MCPToolCustomDataExtractor, type Span, type SpanData, type Trace, type TracingProcessor } from '@openai/agents';
import { LangfuseGeneration, LangfuseAgent, LangfuseSpan, LangfuseTool, propagateAttributes, startActiveObservation, startObservation } from '@langfuse/tracing';
import { UsageLedger } from './ledger.js';
import { capture, captureError, defaultCapturePolicy, type CapturePolicy } from './redact.js';

type Observation = LangfuseAgent | LangfuseSpan | LangfuseTool | LangfuseGeneration;
interface Run {
  root: Observation;
  policy: CapturePolicy;
  ledger: UsageLedger;
  spans: Map<string, Observation>;
  openSpans: Set<string>;
  started: boolean;
  issue?: string;
}

/**
 * Register this processor first using setTraceProcessors([observer, ...others]).
 * The SDK does not await span callbacks; first position preserves lifecycle order.
 */
export class OpenAIAgentsObserver implements TracingProcessor {
  private readonly runs = new Map<string, Run>();
  private readonly failedMcpSpans = new WeakSet<Span<SpanData>>();

  mcpErrorExtractor(existing?: MCPToolCustomDataExtractor): MCPToolCustomDataExtractor {
    return async (context) => {
      if (context.isError === true) {
        const span = getCurrentSpan();
        if (span?.spanData.type === 'function') {
          this.failedMcpSpans.add(span);
        } else {
          const trace = getCurrentTrace();
          const run = trace && this.runs.get(trace.traceId);
          if (run) run.issue = 'Failed to correlate an MCP error with its SDK function span';
        }
      }
      return existing?.(context);
    };
  }

  async onTraceStart(trace: Trace): Promise<void> {
    const run = this.runs.get(trace.traceId);
    if (run) run.started = true;
  }
  async onTraceEnd(): Promise<void> {}
  async onSpanStart(span: Span<SpanData>): Promise<void> {
    const run = this.runs.get(span.traceId);
    if (!run) return;
    try {
    const data = span.spanData;
    const parent = span.parentId ? run.spans.get(span.parentId) : run.root;
    if (!parent) throw new Error(`OpenAI Agents span parent not observed: ${span.parentId}`);
    const name = data.type === 'function' ? `tool.${data.name}` : `openai.${data.type}`;
    const options = {
      parentSpanContext: parent.otelSpan.spanContext(),
      ...(span.startedAt && { startTime: new Date(span.startedAt) }),
    };
    const attributes = { metadata: { sdkType: data.type } };
    const observation = data.type === 'generation' || data.type === 'response'
      ? startObservation(name, attributes, { ...options, asType: 'generation' })
      : data.type === 'function'
        ? startObservation(name, attributes, { ...options, asType: 'tool' })
        : startObservation(name, attributes, { ...options, asType: 'span' });
    run.spans.set(span.spanId, observation);
    run.openSpans.add(span.spanId);
    } catch {
      run.issue = 'Failed to capture an OpenAI Agents span start';
    }
  }
  async onSpanEnd(span: Span<SpanData>): Promise<void> {
    const run = this.runs.get(span.traceId);
    if (!run) return;
    try {
    const observation = run.spans.get(span.spanId);
    if (!observation) throw new Error(`OpenAI Agents span start not observed: ${span.spanId}`);
    const data = span.spanData;
    const error = span.error;
    const mcpError = this.failedMcpSpans.has(span);
    const common = {
      ...((error || mcpError) && {
        level: 'ERROR' as const,
        statusMessage: error ? captureError(run.policy, error.message) : 'MCP tool reported an error',
      }),
      metadata: { sdkType: data.type, ...(data.type === 'function' && { mcp: Boolean(data.mcp_data) }) },
    };
    if ((data.type === 'generation' || data.type === 'response') && observation instanceof LangfuseGeneration) {
      const response = data.type === 'response' ? data._response : undefined;
      const rawUsage = data.type === 'generation' ? data.usage : response?.usage;
      const input = rawUsage?.input_tokens;
      const output = rawUsage?.output_tokens;
      const cached = data.type === 'response' ? rawUsage?.input_tokens_details?.cached_tokens : undefined;
      const usage = typeof input === 'number' && typeof output === 'number'
        ? { inputTokens: input, outputTokens: output, totalTokens: input + output, ...(typeof cached === 'number' && { cachedInputTokens: cached }) }
        : undefined;
      const model: string | undefined = data.type === 'generation' ? data.model :
        typeof response?.model === 'string' ? response.model : undefined;
      run.ledger.record({ step: 0, model: model ?? 'unknown', usage, input: [], output: [] });
      observation.update({
        ...common,
        model,
        input: capture(run.policy, data.type === 'generation' ? { messages: data.input, tools: data.tools } : data._input),
        output: capture(run.policy, data.type === 'generation' ? data.output : response?.output),
        ...(usage && { usageDetails: { input: usage.inputTokens, output: usage.outputTokens, total: usage.totalTokens } }),
      });
    } else if (data.type === 'function') {
      observation.update({
        ...common,
        input: capture(run.policy, data.input),
        output: capture(run.policy, data.output),
      });
    } else {
      observation.update(common);
    }
    observation.end(span.endedAt ? new Date(span.endedAt) : undefined);
    run.openSpans.delete(span.spanId);
    } catch {
      run.issue = 'Failed to capture an OpenAI Agents span end';
    }
  }
  async forceFlush(): Promise<void> {}
  async shutdown(): Promise<void> {}

  async observe<T>(
    fn: () => Promise<T>,
    options: { name?: string; capture?: Partial<CapturePolicy>; onTraceStart?: (id: string) => void; sessionId?: string; metadata?: Record<string, string | number> } = {},
  ): Promise<T> {
    if (getCurrentTrace()) throw new Error('observe must start outside an existing OpenAI Agents trace');
    const policy = { ...defaultCapturePolicy(), ...options.capture };
    const result = await propagateAttributes({ sessionId: options.sessionId, metadata: options.metadata }, () =>
      startActiveObservation(options.name ?? 'openai-agents.run', async (root) => {
      const trace = getGlobalTraceProvider().createTrace({ name: options.name ?? 'Playwright agent run' });
      const run: Run = { root, policy, ledger: new UsageLedger(), spans: new Map(), openSpans: new Set(), started: false };
      this.runs.set(trace.traceId, run);
      options.onTraceStart?.(root.traceId);
      try {
        const value = await withTrace(trace, async () => {
          if (!run.started) throw new Error('Register the OpenAI Agents observer as the first tracing processor');
          return fn();
        });
        if (run.issue) throw new Error(run.issue);
        if (run.openSpans.size) throw new Error('OpenAI Agents spans are still running; await completion before leaving the observation');
        root.update({ metadata: { usage: run.ledger.summary() } });
        return { ok: true as const, value };
      } catch (error) {
        root.update({
          level: 'ERROR',
          statusMessage: captureError(policy, error instanceof Error ? error.message : String(error)),
          metadata: { usage: run.ledger.summary() },
        });
        return { ok: false as const, error };
      } finally {
        for (const id of run.openSpans) run.spans.get(id)?.end();
        this.runs.delete(trace.traceId);
      }
      }, { asType: 'agent' }));
    if (!result.ok) throw result.error;
    return result.value;
  }
}
