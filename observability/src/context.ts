import { estimateTokens } from './tokens.js';
import type { ChatMessage, LlmRequest, ToolCall } from './types.js';

export type SegmentKind =
  | 'system'
  | 'skill'
  | 'tool_definition'
  | 'user'
  | 'assistant_text'
  | 'tool_call'
  | 'tool_result';

/** One attributable slice of a request (input side) or a response (output side). */
export interface ContextSegment {
  kind: SegmentKind;
  label: string;
  /** Tool this segment belongs to (definition, call arguments or result). */
  tool?: string;
  /** Skill this segment belongs to (injected SKILL.md or one of its guides). */
  skill?: string;
  /** Stable id used to tell whether a tool result was already sent before. */
  key?: string;
  chars: number;
  /** Local tokenizer estimate. */
  estimatedTokens: number;
  /** Estimate scaled so the segments add up to the provider-reported total. */
  tokens: number;
}

const stringify = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

function segment(
  partial: Omit<ContextSegment, 'chars' | 'estimatedTokens' | 'tokens'>,
  text: string,
): ContextSegment {
  const estimatedTokens = estimateTokens(text);
  return { ...partial, chars: text.length, estimatedTokens, tokens: estimatedTokens };
}

/** Splits an outgoing request into the parts that make up the context window. */
export function analyzeRequest(request: Pick<LlmRequest, 'messages' | 'tools'>): ContextSegment[] {
  const segments: ContextSegment[] = [];

  for (const tool of request.tools ?? []) {
    segments.push(
      segment({ kind: 'tool_definition', label: `tool definition: ${tool.name}`, tool: tool.name }, stringify(tool)),
    );
  }

  request.messages.forEach((message, index) => {
    const at = `#${index}`;
    switch (message.role) {
      case 'system':
        segments.push(
          message.origin?.skill
            ? segment(
                { kind: 'skill', label: message.origin.label ?? `skill: ${message.origin.skill}`, skill: message.origin.skill },
                message.content,
              )
            : segment({ kind: 'system', label: `system ${at}` }, message.content),
        );
        break;
      case 'user':
        segments.push(segment({ kind: 'user', label: `user ${at}` }, message.content));
        break;
      case 'assistant':
        segments.push(...analyzeAssistant(message, at));
        break;
      case 'tool':
        segments.push(
          segment(
            {
              kind: 'tool_result',
              label: `tool result: ${message.name ?? 'unknown'} ${at}`,
              tool: message.name,
              skill: message.origin?.skill,
              key: message.toolCallId,
            },
            message.content,
          ),
        );
        break;
    }
  });

  return segments;
}

/** Splits a model response into prose and per-tool-call argument segments. */
export function analyzeAssistant(message: ChatMessage, at = ''): ContextSegment[] {
  const segments: ContextSegment[] = [];
  if (message.content) {
    segments.push(segment({ kind: 'assistant_text', label: `assistant ${at}`.trim() }, message.content));
  }
  for (const call of message.toolCalls ?? []) {
    segments.push(
      segment(
        { kind: 'tool_call', label: `tool call: ${call.name} ${at}`.trim(), tool: call.name, key: call.id },
        callText(call),
      ),
    );
  }
  return segments;
}

const callText = (call: ToolCall) => `${call.name}(${JSON.stringify(call.arguments)})`;

/**
 * Scales segment estimates so they add up to the provider-reported total.
 * The provider number stays the source of truth; this only splits it.
 * Returns the factor so a large drift between estimate and reality is visible.
 */
export function calibrate(segments: ContextSegment[], reportedTotal: number): { factor: number; estimatedTotal: number } {
  const estimatedTotal = segments.reduce((sum, s) => sum + s.estimatedTokens, 0);
  const factor = estimatedTotal > 0 ? reportedTotal / estimatedTotal : 0;
  let assigned = 0;
  segments.forEach((s, i) => {
    // Largest-remainder style: last segment absorbs rounding so the sum is exact.
    s.tokens = i === segments.length - 1 ? Math.max(0, reportedTotal - assigned) : Math.round(s.estimatedTokens * factor);
    assigned += s.tokens;
  });
  return { factor, estimatedTotal };
}
