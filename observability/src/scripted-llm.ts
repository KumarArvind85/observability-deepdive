import { estimateTokens } from './tokens.js';
import type { ChatMessage, LlmClient, LlmRequest, LlmResponse } from './types.js';

/**
 * Deterministic model for demos and tests. Replies come from `script`, in order
 * (nested tool calls consume entries too). Usage is derived from the request
 * size and deliberately differs from the local estimate, the way a real
 * provider's counts do, so calibration is exercised.
 */
export function createScriptedLlm(
  script: Array<ChatMessage | ((request: LlmRequest) => ChatMessage)>,
  options: { inputScale?: number } = {},
): LlmClient & { requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  let index = 0;
  return {
    requests,
    async complete(request) {
      requests.push(structuredClone(request));
      const entry = script[index++];
      if (!entry) throw new Error('Scripted LLM ran out of responses');
      const message = typeof entry === 'function' ? entry(request) : entry;

      const inputText = [
        ...request.messages.map((m) => m.content + JSON.stringify(m.toolCalls ?? '')),
        JSON.stringify(request.tools ?? []),
      ].join('\n');
      const inputTokens = Math.round(estimateTokens(inputText) * (options.inputScale ?? 1.07)) + 3 * request.messages.length;
      const outputTokens = estimateTokens(message.content + JSON.stringify(message.toolCalls ?? '')) + 2;
      return {
        message,
        usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
        finishReason: message.toolCalls?.length ? 'tool_calls' : 'stop',
        model: request.model,
      } satisfies LlmResponse;
    },
  };
}
