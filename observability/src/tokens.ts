import { getEncoding, type Tiktoken } from 'js-tiktoken';

let encoder: Tiktoken | undefined;

/**
 * Local token estimate (o200k_base). Exact for recent OpenAI models, an
 * approximation for others. Only used to split the provider-reported total
 * across context segments; it is never reported as the billed number.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  encoder ??= getEncoding('o200k_base');
  return encoder.encode(text, [], []).length;
}
