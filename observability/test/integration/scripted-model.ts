import { Usage, withGenerationSpan, type Model, type ModelRequest, type ModelResponse } from '@openai/agents';

export class ScriptedModel implements Model {
  private calls = 0;
  receivedToolResult = false;

  constructor(private readonly query = 'private-query') {}

  async getResponse(request: ModelRequest) {
    const first = this.calls++ === 0;
    if (!first) {
      const expected = this.query === 'trigger-failure' ? 'Error' : `local-result:${this.query}`;
      this.receivedToolResult = JSON.stringify(request.input).includes(expected);
    }
    return withGenerationSpan(async (span) => {
      span.spanData.model = 'offline-test-model';
      span.spanData.usage = { input_tokens: 10, output_tokens: 3 };
      return {
        usage: new Usage({ requests: 1, inputTokens: 10, outputTokens: 3, totalTokens: 13 }),
        output: first
          ? [{ type: 'function_call', name: 'inspect_page', callId: 'call-1', arguments: JSON.stringify({ query: this.query }) }]
          : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'completed' }] }],
      } satisfies ModelResponse;
    });
  }

  async *getStreamedResponse(request: ModelRequest): ReturnType<Model['getStreamedResponse']> {
    yield { type: 'response_started' };
    const response = await this.getResponse(request);
    if (response.output.some((item) => item.type === 'message')) {
      yield { type: 'output_text_delta', delta: 'completed' };
    }
    yield { type: 'response_done', response: { id: 'scripted-response', ...response } };
  }
}
