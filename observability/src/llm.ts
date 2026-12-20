import { startActiveObservation } from '@langfuse/tracing';
import { analyzeAssistant, analyzeRequest, calibrate, type ContextSegment } from './context.js';
import { capture, captureError, defaultCapturePolicy } from './redact.js';
import { priceCall, REFERENCE_PRICES, type CostSource } from './pricing.js';
import { currentRun } from './run-context.js';
import type { LlmClient, LlmRequest, LlmResponse } from './types.js';

const METHOD = 'tokenizer estimate (o200k_base) scaled to provider-reported usage';

const brief = (s: ContextSegment) => ({
  kind: s.kind,
  label: s.label,
  tokens: s.tokens,
  estimatedTokens: s.estimatedTokens,
  chars: s.chars,
  ...(s.tool && { tool: s.tool }),
  ...(s.skill && { skill: s.skill }),
});

/**
 * Wraps any LlmClient so every call becomes one Langfuse *generation* that
 * records the final request (after skills, history and tool definitions are
 * assembled), the response, and provider-reported token usage.
 *
 * This is the capture point for "what actually went into the context window".
 */
export function withLangfuseGeneration(inner: LlmClient, options: { name?: string } = {}): LlmClient {
  return {
    async complete(request: LlmRequest): Promise<LlmResponse> {
      const run = currentRun();
      const policy = run?.capture ?? defaultCapturePolicy();
      const insideTool = run?.currentTool;
      const step = insideTool ? undefined : run ? ++run.counter.llmStep : undefined;
      const name = insideTool
        ? `llm.call (inside ${insideTool})`
        : `${options.name ?? 'llm.call'}${step ? ` #${step}` : ''}`;

      const outcome = await startActiveObservation(
        name,
        async (generation) => {
          let startedAt = Date.now();
          try {
            const inputSegments = analyzeRequest(request);
            generation.update({
              model: request.model,
              modelParameters: {
                ...(request.temperature !== undefined && { temperature: request.temperature }),
                ...(request.maxOutputTokens !== undefined && { maxOutputTokens: request.maxOutputTokens }),
              },
              input: capture(policy, { messages: request.messages, tools: request.tools ?? [] }),
              metadata: {
                ...(step && { step }),
                ...(insideTool && { insideTool }),
                estimatedInputTokens: inputSegments.reduce((n, s) => n + s.estimatedTokens, 0),
              },
            });

            startedAt = Date.now();
            const response = await inner.complete(request);
            const { usage } = response;
            const servedModel = response.model ?? request.model;
            const cost = usage ? priceCall(servedModel, usage, run?.pricing) : undefined;
            // Reference prices only feed the local report; Langfuse prices known models itself.
            const localCost = cost ?? (usage ? priceCall(servedModel, usage, REFERENCE_PRICES) : undefined);
            const costSource: CostSource | undefined = cost ? 'price-table' : localCost ? 'reference' : undefined;
            const input = usage ? calibrate(inputSegments, usage.inputTokens) : undefined;
            const outputSegments = analyzeAssistant(response.message);
            if (usage) calibrate(outputSegments, usage.outputTokens);

            generation.update({
              model: servedModel,
              output: capture(policy, response.message),
              ...(cost && { costDetails: { input: cost.input, output: cost.output, total: cost.total } }),
              ...(usage && { usageDetails: {
                input: usage.inputTokens,
                output: usage.outputTokens,
                total: usage.totalTokens,
                ...(usage.cachedInputTokens !== undefined && { input_cached_tokens: usage.cachedInputTokens }),
                ...(usage.reasoningTokens !== undefined && { output_reasoning_tokens: usage.reasoningTokens }),
              } }),
              metadata: {
                latencyMs: Date.now() - startedAt,
                finishReason: response.finishReason,
                contextWindow: {
                  method: input ? METHOD : 'tokenizer estimate; provider usage unavailable',
                  ...(usage && { reportedInputTokens: usage.inputTokens }),
                  estimatedInputTokens: input?.estimatedTotal ?? inputSegments.reduce((n, s) => n + s.estimatedTokens, 0),
                  ...(input && { calibrationFactor: Number(input.factor.toFixed(3)) }),
                  segments: inputSegments.map(brief),
                },
                outputBreakdown: outputSegments.map(brief),
                ...(localCost && { localCost: { usd: localCost.total, source: costSource } }),
              },
            });

            run?.ledger.record({
              step: step ?? 0,
              model: servedModel,
              usage,
              costUsd: localCost?.total,
              costSource,
              input: inputSegments,
              output: outputSegments,
              insideTool,
            });
            return { ok: true as const, response };
          } catch (error) {
            generation.update({
              level: 'ERROR',
              statusMessage: captureError(policy, error instanceof Error ? error.message : String(error)),
              metadata: { latencyMs: Date.now() - startedAt },
            });
            return { ok: false as const, error };
          }
        },
        { asType: 'generation' },
      );
      if (!outcome.ok) throw outcome.error;
      return outcome.response;
    },
  };
}
