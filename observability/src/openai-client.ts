import type { ChatMessage, LlmClient, LlmRequest, LlmResponse } from './types.js';

/**
 * OpenAI Chat Completions adapter. `openai` is an optional dependency, so it is
 * imported lazily. Use `new OpenAI()` (reads OPENAI_API_KEY) or inject a client.
 *
 * Do NOT also wrap the client with `@langfuse/openai`: this package already
 * records each call as a generation, and doing both would double-count tokens.
 */
export async function createOpenAiClient(client?: unknown): Promise<LlmClient> {
  const openai = (client ?? new (await import('openai')).default()) as import('openai').default;
  return {
    async complete(request: LlmRequest): Promise<LlmResponse> {
      const completion = await openai.chat.completions.create({
        model: request.model,
        messages: request.messages.map(toOpenAiMessage),
        ...(request.tools?.length && {
          tools: request.tools.map((t) => ({
            type: 'function' as const,
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
        }),
        ...(request.temperature !== undefined && { temperature: request.temperature }),
        ...(request.maxOutputTokens !== undefined && { max_completion_tokens: request.maxOutputTokens }),
      });

      const choice = completion.choices[0];
      if (!choice) throw new Error('OpenAI returned no choices');
      const usage = completion.usage;
      return {
        model: completion.model,
        finishReason: choice.finish_reason,
        message: {
          role: 'assistant',
          content: choice.message.content ?? '',
          toolCalls: choice.message.tool_calls
            ?.filter((c) => c.type === 'function')
            .map((c) => ({ id: c.id, name: c.function.name, arguments: parseArgs(c.function.arguments) })),
        },
        usage: {
          inputTokens: usage?.prompt_tokens ?? 0,
          outputTokens: usage?.completion_tokens ?? 0,
          totalTokens: usage?.total_tokens ?? 0,
          cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens,
          reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens,
        },
      };
    },
  };
}

const parseArgs = (raw: string): Record<string, unknown> => {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { _unparsed: raw };
  }
};

function toOpenAiMessage(m: ChatMessage): import('openai/resources/chat/completions').ChatCompletionMessageParam {
  switch (m.role) {
    case 'assistant':
      return {
        role: 'assistant',
        content: m.content || null,
        ...(m.toolCalls?.length && {
          tool_calls: m.toolCalls.map((c) => ({
            id: c.id,
            type: 'function' as const,
            function: { name: c.name, arguments: JSON.stringify(c.arguments) },
          })),
        }),
      };
    case 'tool':
      return { role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content };
    default:
      return { role: m.role, content: m.content };
  }
}
