import { propagateAttributes, startActiveObservation } from '@langfuse/tracing';
import { capture, captureError, defaultCapturePolicy, type CapturePolicy } from './redact.js';
import { UsageLedger, type RunUsageSummary } from './ledger.js';
import { withLangfuseGeneration } from './llm.js';
import type { PriceRule } from './pricing.js';
import { runWith, type RunState } from './run-context.js';
import { loadSkill, skillMessage, type LoadedSkill } from './skill.js';
import { executeToolCall, type Tool } from './tools.js';
import type { ChatMessage, LlmClient } from './types.js';

/** Identifiers that tie a trace back to the Playwright test / CI run that produced it. */
export type RunCorrelation = Record<string, string | number | undefined>;

export interface AgentRunOptions {
  task: string;
  /** Path to the SKILL.md the agent runs under. */
  skillPath: string;
  /** Raw provider client. runAgent wraps it, so don't pass an already-traced one. */
  llm: LlmClient;
  model: string;
  /** Model for calls made inside tools. Defaults to `model`. */
  nestedModel?: string;
  tools: Tool[] | ((skill: LoadedSkill) => Tool[]);
  systemPrompt?: string;
  maxSteps?: number;
  temperature?: number;
  capture?: Partial<CapturePolicy>;
  /** Prices for models Langfuse doesn't know. Defaults to DEFAULT_PRICES (scripted demo models only). */
  pricing?: PriceRule[];
  traceName?: string;
  tags?: string[];
  correlation?: RunCorrelation;
  /** Called with the trace id as soon as the run starts, so a caller can find the trace even if the run throws. */
  onTraceStart?: (traceId: string) => void;
}

export interface AgentResult {
  finalText: string;
  traceId: string;
  steps: number;
  stopReason: 'completed' | 'max_steps';
  usage: RunUsageSummary;
}

const DEFAULT_SYSTEM_PROMPT =
  'You are a browser-automation agent. Follow the loaded skill exactly. ' +
  'Use tools to act, and finish with a short plain-text summary of what you did.';

/** Propagated metadata values must stay under 200 chars once JSON-encoded. */
const propagable = (correlation: RunCorrelation = {}) =>
  Object.fromEntries(
    Object.entries(correlation)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 150) : v]),
  );

export function runAgent(options: AgentRunOptions): Promise<AgentResult> {
  const policy: CapturePolicy = { ...defaultCapturePolicy(), ...options.capture };
  const state: RunState = {
    ledger: new UsageLedger(),
    capture: policy,
    pricing: options.pricing,
    counter: { llmStep: 0 },
  };
  const correlation = options.correlation ?? {};
  const sessionId = typeof correlation.runId === 'string' ? correlation.runId : undefined;

  return propagateAttributes(
    {
      traceName: options.traceName ?? (correlation.testTitle ? String(correlation.testTitle).slice(0, 190) : 'agent-run'),
      sessionId,
      tags: options.tags,
      metadata: propagable(correlation),
    },
    async () => {
      const outcome = await startActiveObservation(
        'agent.run',
        (root) =>
          runWith(state, async () => {
            try {
              options.onTraceStart?.(root.traceId);
              root.update({ input: capture(policy, { task: options.task, skillPath: options.skillPath, model: options.model }) });
              const skill = await loadSkill(options.skillPath);
              // From here on every span carries which skill (and which exact file version) was active.
              const result = await propagateAttributes(
                {
                  skillsAvailable: [{ name: skill.name }],
                  metadata: { skill: skill.name, skillVersion: skill.version, skillSha256: skill.sha256 },
                },
                async () => {
                  const result = await loop(options, skill, state);
                  root.update({
                    output: capture(policy, result.finalText),
                    metadata: { steps: result.steps, stopReason: result.stopReason, usage: result.usage },
                    ...(result.stopReason === 'max_steps' && { level: 'WARNING' as const }),
                  });
                  return { ...result, traceId: root.traceId };
                },
              );
              return { ok: true as const, result };
            } catch (error) {
              root.update({
                level: 'ERROR',
                statusMessage: captureError(policy, error instanceof Error ? error.message : String(error)),
                // Keep what was spent before the failure.
                metadata: { usage: state.ledger.summary() },
              });
              return { ok: false as const, error };
            }
          }),
        { asType: 'agent' },
      );
      if (!outcome.ok) throw outcome.error;
      return outcome.result;
    },
  );
}

async function loop(options: AgentRunOptions, skill: LoadedSkill, state: RunState): Promise<Omit<AgentResult, 'traceId'>> {
  const tools = new Map(
    (typeof options.tools === 'function' ? options.tools(skill) : options.tools).map((t) => [t.definition.name, t] as const),
  );
  const llm = withLangfuseGeneration(options.llm);
  const ctx = { llm, nestedModel: options.nestedModel ?? options.model };
  const definitions = [...tools.values()].map((t) => t.definition);
  const maxSteps = options.maxSteps ?? 15;

  // The full context window starts here: base prompt + skill + task, then grows each step.
  const messages: ChatMessage[] = [
    { role: 'system', content: options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT },
    skillMessage(skill),
    { role: 'user', content: options.task },
  ];

  let finalText = '';
  let stopReason: AgentResult['stopReason'] = 'max_steps';
  let steps = 0;
  while (steps < maxSteps) {
    steps += 1;
    const response = await llm.complete({
      model: options.model,
      messages,
      tools: definitions,
      temperature: options.temperature,
    });
    messages.push(response.message);

    const calls = response.message.toolCalls ?? [];
    if (calls.length === 0) {
      finalText = response.message.content;
      stopReason = 'completed';
      break;
    }
    for (const call of calls) {
      const outcome = await executeToolCall(call, tools, ctx, { step: steps, skill: skill.name });
      messages.push({
        role: 'tool',
        toolCallId: call.id,
        name: call.name,
        content: outcome.content,
        ...(tools.get(call.name)?.resultIsSkillContent && { origin: { skill: skill.name } }),
      });
    }
  }
  return { finalText, steps, stopReason, usage: state.ledger.summary() };
}
