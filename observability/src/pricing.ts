import type { LlmUsage } from './types.js';

/**
 * Optional price table for models Langfuse has no price for (e.g. the scripted
 * demo model, a private deployment). Listed models get `costDetails` sent with
 * the generation; Langfuse then uses it instead of inferring a price.
 * Models that are not listed are left to Langfuse's own pricing.
 */
export interface PriceRule {
  /** Model name: exact string, or a RegExp tested against it. */
  match: string | RegExp;
  /** USD per 1M input tokens. */
  inputPerMillion: number;
  /** USD per 1M output tokens. */
  outputPerMillion: number;
  /** USD per 1M cached input tokens. Defaults to the input rate. */
  cachedInputPerMillion?: number;
}

/** Illustrative rates for the offline demo model, mirroring gpt-4.1-mini. Not real spend. */
export const DEFAULT_PRICES: PriceRule[] = [
  { match: /^scripted-/, inputPerMillion: 0.4, outputPerMillion: 1.6, cachedInputPerMillion: 0.1 },
];

/**
 * List prices used only for the local report (never sent to Langfuse, which has its own).
 * Taken from Langfuse's model table; cached input is billed at the input rate here, so
 * estimates can be slightly high when prompt caching kicks in. Update when prices change.
 */
export const REFERENCE_PRICES: PriceRule[] = [
  { match: /^(openai\/)?gpt-4\.1-nano(-\d{4}-\d{2}-\d{2})?$/, inputPerMillion: 0.1, outputPerMillion: 0.4 },
  { match: /^(openai\/)?gpt-4\.1-mini(-\d{4}-\d{2}-\d{2})?$/, inputPerMillion: 0.4, outputPerMillion: 1.6 },
  { match: /^(openai\/)?gpt-4\.1(-\d{4}-\d{2}-\d{2})?$/, inputPerMillion: 2, outputPerMillion: 8 },
];

export type CostSource = 'price-table' | 'reference';

export interface Cost {
  input: number;
  output: number;
  total: number;
}

const matches = (rule: PriceRule, model: string) =>
  typeof rule.match === 'string' ? rule.match === model : rule.match.test(model);

/** Returns the USD cost for one call, or undefined when no rule lists this model. */
export function priceCall(model: string, usage: LlmUsage, rules: PriceRule[] = DEFAULT_PRICES): Cost | undefined {
  const rule = rules.find((r) => matches(r, model));
  if (!rule) return undefined;
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
  const input =
    ((usage.inputTokens - cached) * rule.inputPerMillion + cached * (rule.cachedInputPerMillion ?? rule.inputPerMillion)) /
    1_000_000;
  const output = (usage.outputTokens * rule.outputPerMillion) / 1_000_000;
  return { input, output, total: input + output };
}
