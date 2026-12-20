import type { ContextSegment, SegmentKind } from './context.js';
import type { CostSource } from './pricing.js';
import type { LlmUsage } from './types.js';

export interface CallRecord {
  step: number;
  model: string;
  usage?: LlmUsage;
  input: ContextSegment[];
  output: ContextSegment[];
  /** Set when the model call was made by a tool (a nested call), not by the agent loop. */
  insideTool?: string;
  /** USD for this call, when either price table lists the model. */
  costUsd?: number;
  costSource?: CostSource;
}

interface TokenTriple {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ToolUsage {
  calls: number;
  /** Tool schema tokens, summed over every request that carried the schema. */
  definitionTokensBilled: number;
  /** Output tokens the model spent writing this tool's call arguments. */
  argumentTokens: number;
  /** Result tokens counted once, when first sent to the model. */
  resultTokensFirstSent: number;
  /** Result tokens summed over every later request that re-sent the result as history. */
  resultTokensBilled: number;
  /** Model calls made *inside* the tool. Real calls: already part of the run totals. */
  nestedLlm: TokenTriple;
  /** definition + arguments + results (billed) + nested. Components never overlap. */
  attributedTokens: number;
}

export interface SkillUsage {
  /** Tokens the skill occupies in the first request. */
  firstRequestTokens: number;
  /** Skill tokens summed over every request carrying it (the cost of keeping it loaded). */
  billedInputTokens: number;
  requestsIncluded: number;
}

export interface RunUsageSummary {
  /** Provider-reported. All calls, including nested ones. */
  llmCalls: number;
  /** Calls without provider-reported usage; token totals are partial when nonzero. */
  unreportedUsageCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  callsWithCachedInputUsage: number;
  /**
   * USD for calls with a known price: the run's price table (also sent to Langfuse) or the
   * local reference prices (report only). Calls to unknown models are counted in `unpricedCalls`.
   */
  costUsd: number;
  unpricedCalls: number;
  attribution: string;
  /** Provider-reported input tokens of agent-loop requests, split by segment kind. */
  inputByKind: Partial<Record<SegmentKind, number>>;
  bySkill: Record<string, SkillUsage>;
  byTool: Record<string, ToolUsage>;
}

const emptyTriple = (): TokenTriple => ({ calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });

export class UsageLedger {
  private readonly records: CallRecord[] = [];

  record(call: CallRecord): void {
    this.records.push(call);
  }

  get calls(): readonly CallRecord[] {
    return this.records;
  }

  summary(): RunUsageSummary {
    const out: RunUsageSummary = {
      llmCalls: this.records.length,
      unreportedUsageCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
      callsWithCachedInputUsage: 0,
      costUsd: 0,
      unpricedCalls: 0,
      attribution:
        'totals are provider-reported; per-skill/tool figures are tokenizer estimates scaled to those totals',
      inputByKind: {},
      bySkill: {},
      byTool: {},
    };
    const tool = (name: string): ToolUsage =>
      (out.byTool[name] ??= {
        calls: 0,
        definitionTokensBilled: 0,
        argumentTokens: 0,
        resultTokensFirstSent: 0,
        resultTokensBilled: 0,
        nestedLlm: emptyTriple(),
        attributedTokens: 0,
      });
    const seenResults = new Set<string>();

    for (const r of this.records) {
      if (!r.usage) {
        out.unreportedUsageCalls += 1;
        out.unpricedCalls += 1;
        continue;
      }
      out.inputTokens += r.usage.inputTokens;
      out.outputTokens += r.usage.outputTokens;
      out.totalTokens += r.usage.totalTokens;
      out.cachedInputTokens += r.usage.cachedInputTokens ?? 0;
      if (r.usage.cachedInputTokens !== undefined) out.callsWithCachedInputUsage += 1;
      out.costUsd += r.costUsd ?? 0;
      if (r.costUsd === undefined) out.unpricedCalls += 1;

      if (r.insideTool) {
        const nested = tool(r.insideTool).nestedLlm;
        nested.calls += 1;
        nested.inputTokens += r.usage.inputTokens;
        nested.outputTokens += r.usage.outputTokens;
        nested.totalTokens += r.usage.totalTokens;
        continue;
      }

      const skillsInRequest = new Set<string>();
      for (const s of r.input) {
        out.inputByKind[s.kind] = (out.inputByKind[s.kind] ?? 0) + s.tokens;
        if (s.kind === 'tool_definition' && s.tool) tool(s.tool).definitionTokensBilled += s.tokens;
        if (s.kind === 'tool_result' && s.tool) {
          const first = !seenResults.has(s.key ?? s.label);
          seenResults.add(s.key ?? s.label);
          if (first) tool(s.tool).resultTokensFirstSent += s.tokens;
          tool(s.tool).resultTokensBilled += s.tokens;
        }
        if (s.skill) {
          const skill = (out.bySkill[s.skill] ??= { firstRequestTokens: 0, billedInputTokens: 0, requestsIncluded: 0 });
          if (skill.requestsIncluded === 0 && s.kind === 'skill') skill.firstRequestTokens = s.tokens;
          skill.billedInputTokens += s.tokens;
          skillsInRequest.add(s.skill);
        }
      }
      for (const name of skillsInRequest) out.bySkill[name]!.requestsIncluded += 1;

      for (const s of r.output) {
        if (s.kind === 'tool_call' && s.tool) {
          tool(s.tool).calls += 1;
          tool(s.tool).argumentTokens += s.tokens;
        }
      }
    }

    for (const t of Object.values(out.byTool)) {
      t.attributedTokens = t.definitionTokensBilled + t.argumentTokens + t.resultTokensBilled + t.nestedLlm.totalTokens;
    }
    return out;
  }
}
