/** Provider-neutral shapes at the LLM client boundary. */

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Assistant messages: tool calls requested by the model. */
  toolCalls?: ToolCall[];
  /** Tool messages: which call this answers. */
  toolCallId?: string;
  name?: string;
  /**
   * Observability-only label. Never sent to the provider; lets the context
   * breakdown attribute tokens to a skill (e.g. the injected SKILL.md).
   */
  origin?: { skill?: string; label?: string };
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>;
}

export interface LlmRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxOutputTokens?: number;
}

/** Token counts exactly as reported by the provider. */
export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
}

export interface LlmResponse {
  message: ChatMessage;
  /** Omitted when the provider did not return token usage. */
  usage?: LlmUsage;
  finishReason: string;
  /** Model actually served, when the provider reports it. */
  model?: string;
}

export interface LlmClient {
  complete(request: LlmRequest): Promise<LlmResponse>;
}
