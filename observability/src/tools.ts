import { startActiveObservation } from '@langfuse/tracing';
import { capture, captureError, defaultCapturePolicy } from './redact.js';
import { currentRun, withTool } from './run-context.js';
import { estimateTokens } from './tokens.js';
import type { LlmClient, ToolCall, ToolDefinition } from './types.js';

export interface ToolContext {
  /** Traced client: model calls a tool makes appear as child generations of its span. */
  llm: LlmClient;
  /** Model for nested calls. */
  nestedModel: string;
}

export interface Tool {
  definition: ToolDefinition;
  /** Result text is skill content (e.g. a guide), so its tokens are also attributed to the skill. */
  resultIsSkillContent?: boolean;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

/** Results bigger than this are cut before they reach the model (and the context window). */
const MAX_RESULT_CHARS = 20_000;

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

/**
 * Runs one tool call inside a `tool.<name>` span. Errors are returned to the
 * model as text (so it can recover) and flagged ERROR on the span.
 */
export function executeToolCall(
  call: ToolCall,
  tools: Map<string, Tool>,
  ctx: ToolContext,
  meta: { step: number; skill?: string },
): Promise<ToolOutcome> {
  const policy = currentRun()?.capture ?? defaultCapturePolicy();
  return startActiveObservation(
    `tool.${call.name}`,
    async (span) => {
      span.update({
        input: capture(policy, call.arguments),
        metadata: { toolCallId: call.id, step: meta.step, ...(meta.skill && { skill: meta.skill }) },
      });
      const startedAt = Date.now();
      const tool = tools.get(call.name);
      let content: string;
      let isError = false;
      try {
        if (!tool) throw new Error(`Unknown tool: ${call.name}`);
        content = await withTool(call.name, () => tool.execute(call.arguments, ctx));
      } catch (error) {
        isError = true;
        content = `Error: ${error instanceof Error ? error.message : String(error)}`;
      }

      const fullChars = content.length;
      if (fullChars > MAX_RESULT_CHARS) {
        content = `${content.slice(0, MAX_RESULT_CHARS)}\n…[truncated ${fullChars - MAX_RESULT_CHARS} chars]`;
      }
      span.update({
        output: capture(policy, content),
        ...(isError && { level: 'ERROR' as const, statusMessage: captureError(policy, content) }),
        metadata: {
          durationMs: Date.now() - startedAt,
          resultChars: content.length,
          // What this result adds to later requests. A browser action itself uses no LLM tokens.
          resultTokensEstimated: estimateTokens(content),
          truncated: fullChars > MAX_RESULT_CHARS,
        },
      });
      return { content, isError };
    },
    { asType: 'tool' },
  );
}
