import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpenAiClient } from '../src/openai-client.js';

test('preserves missing usage from the OpenAI response', async () => {
  const client = await createOpenAiClient({
    chat: {
      completions: {
        create: async () => ({
          model: 'test-model',
          choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
        }),
      },
    },
  });
  const response = await client.complete({ model: 'test-model', messages: [] });
  assert.equal(response.message.content, 'done');
  assert.equal(response.usage, undefined);
});
