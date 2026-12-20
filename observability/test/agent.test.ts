import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { runAgent, type AgentResult } from '../src/agent.js';
import { createDryRunExecutor, playwrightCliTools } from '../src/playwright-cli-tools.js';
import { createScriptedLlm } from '../src/scripted-llm.js';
import { defaultCapturePolicy } from '../src/redact.js';
import type { ChatMessage, Tool } from '../src/index.js';
import { PLAYWRIGHT_CLI_SKILL_PATH, SCRIPT, TASK } from '../examples/playwright-cli-scenario.js';
import { attr, byName, memoryTracing, parentId } from './helpers.js';

const skillSource = readFileSync(PLAYWRIGHT_CLI_SKILL_PATH, 'utf8');
const cliTools = (skill: Parameters<typeof playwrightCliTools>[0]['skill']) =>
  playwrightCliTools({ skill, exec: createDryRunExecutor() });

describe('playwright-cli skill run', () => {
  const m = memoryTracing();
  const llm = createScriptedLlm(structuredClone(SCRIPT));
  let result: AgentResult;

  before(async () => {
    result = await runAgent({ task: TASK, skillPath: PLAYWRIGHT_CLI_SKILL_PATH, llm, model: 'scripted', tools: cliTools, capture: { mode: 'full' } });
    await m.tracing.flush();
  });
  after(() => m.close());

  test('builds agent > skill.load / generations / tools, with nested call under its tool', () => {
    const spans = m.spans();
    const root = byName(spans, 'agent.run')[0]!;
    assert.equal(attr(root, 'langfuse.observation.type'), 'agent');
    assert.equal(parentId(root), undefined);

    const direct = spans.filter((s) => parentId(s) === root.spanContext().spanId).map((s) => s.name);
    assert.deepEqual(direct, [
      'skill.load', 'llm.call #1', 'tool.read_skill_guide', 'tool.playwright_cli', 'llm.call #2',
      'tool.summarize_page_snapshot', 'llm.call #3', 'tool.playwright_cli', 'llm.call #4',
    ]);

    const tool = byName(spans, 'tool.summarize_page_snapshot')[0]!;
    const nested = byName(spans, /inside summarize_page_snapshot/)[0]!;
    assert.equal(parentId(nested), tool.spanContext().spanId);
    assert.equal(attr(nested, 'langfuse.observation.type'), 'generation');
  });

  test('skill.load records which exact SKILL.md went into the context', () => {
    const span = byName(m.spans(), 'skill.load')[0]!;
    const sha = createHash('sha256').update(skillSource).digest('hex');
    assert.equal(attr(span, 'langfuse.observation.metadata.sha256'), sha);
    assert.equal(attr(span, 'langfuse.observation.metadata.skill'), 'playwright-cli');
    assert.equal(attr(span, 'langfuse.observation.metadata.version'), sha.slice(0, 12));
    assert.ok((attr(span, 'langfuse.observation.metadata.estimatedTokens') as number) > 500);
  });

  test('every generation holds the full assembled context and provider-reported usage', () => {
    const generations = byName(m.spans(), /^llm\.call #\d$/);
    assert.equal(generations.length, 4);

    generations.forEach((span, i) => {
      const input = attr(span, 'langfuse.observation.input') as { messages: ChatMessage[]; tools: unknown[] };
      // What the model was sent is exactly what the span recorded (nothing here needs redaction).
      assert.equal(input.messages.length, llm.requests.filter((r) => r.tools)[i]!.messages.length);
      assert.ok(input.messages.some((x) => x.content.includes('# Browser Automation with playwright-cli')), 'skill body');
      assert.equal(input.tools.length, 3, 'tool definitions');

      const usage = attr(span, 'langfuse.observation.usage_details') as { input: number; output: number; total: number };
      assert.equal(usage.total, usage.input + usage.output);

      const cw = attr(span, 'langfuse.observation.metadata.contextWindow') as {
        reportedInputTokens: number;
        segments: Array<{ kind: string; tokens: number }>;
      };
      assert.equal(cw.reportedInputTokens, usage.input);
      assert.equal(cw.segments.reduce((n, s) => n + s.tokens, 0), usage.input, 'segments add up to the reported total');
    });

    const last = attr(generations[3]!, 'langfuse.observation.input') as { messages: ChatMessage[] };
    assert.ok(last.messages.some((x) => x.role === 'tool' && x.name === 'read_skill_guide'), 'history grows with tool results');
  });

  test('run summary reconciles with provider usage and splits tool tokens', () => {
    const generations = byName(m.spans(), /^llm\.call/);
    const sum = (key: 'input' | 'output' | 'total') =>
      generations.reduce((n, s) => n + (attr(s, 'langfuse.observation.usage_details') as Record<string, number>)[key]!, 0);
    const u = result.usage;
    assert.equal(u.llmCalls, 5);
    assert.equal(u.inputTokens, sum('input'));
    assert.equal(u.outputTokens, sum('output'));
    assert.equal(u.totalTokens, sum('total'));

    // Agent-loop input = all input minus what the nested call used.
    const loopInput = Object.values(u.inputByKind).reduce((n, v) => n + v, 0);
    assert.equal(loopInput, u.inputTokens - u.byTool.summarize_page_snapshot!.nestedLlm.inputTokens);

    const summarize = u.byTool.summarize_page_snapshot!;
    assert.equal(summarize.nestedLlm.calls, 1);
    assert.ok(summarize.nestedLlm.totalTokens > 0);
    assert.equal(u.byTool.playwright_cli!.nestedLlm.calls, 0, 'a plain browser action uses no LLM tokens of its own');
    assert.equal(u.byTool.playwright_cli!.calls, 2);

    const guide = u.byTool.read_skill_guide!;
    assert.ok(guide.resultTokensBilled > guide.resultTokensFirstSent, 'results are re-sent as history');

    const skill = u.bySkill['playwright-cli']!;
    assert.equal(skill.requestsIncluded, 4);
    assert.ok(skill.billedInputTokens > skill.firstRequestTokens * 3);
  });

  test('records trace id and root usage metadata', () => {
    const root = byName(m.spans(), 'agent.run')[0]!;
    assert.equal(result.traceId, root.spanContext().traceId);
    assert.equal((attr(root, 'langfuse.observation.metadata.usage') as { llmCalls: number }).llmCalls, 5);
  });
});

describe('safety', () => {
  test('capture mode defaults to metadata only and rejects invalid settings', () => {
    assert.equal(defaultCapturePolicy({}).mode, 'metadata-only');
    assert.equal(defaultCapturePolicy({ OBSERVABILITY_CAPTURE: 'full' }).mode, 'full');
    assert.throws(() => defaultCapturePolicy({ OBSERVABILITY_CAPTURE: 'unknown' }), /OBSERVABILITY_CAPTURE/);
  });

  test('redacts secrets in spans but the model still receives the real tool output', async () => {
    const m = memoryTracing();
    const secretTool: Tool = {
      definition: { name: 'whoami', description: 'x', parameters: { type: 'object', properties: {} } },
      execute: async () => 'user alice@example.com token=abcd1234efgh5678 Bearer abcdefghijklmnop1234567890',
    };
    const llm = createScriptedLlm([
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'whoami', arguments: {} }] },
      { role: 'assistant', content: 'done' },
    ]);
    await runAgent({ task: 't', skillPath: PLAYWRIGHT_CLI_SKILL_PATH, llm, model: 'm', tools: [secretTool], capture: { mode: 'full' } });
    await m.tracing.flush();

    const sentToModel = llm.requests[1]!.messages.at(-1)!.content;
    assert.match(sentToModel, /alice@example\.com/);

    const everything = m.spans().map((s) => JSON.stringify(s.attributes)).join('\n');
    assert.doesNotMatch(everything, /alice@example\.com|abcd1234efgh5678|abcdefghijklmnop1234567890/);
    assert.match(everything, /\[REDACTED\]/);
    await m.close();
  });

  test('metadata-only capture drops prompt content but keeps token accounting', async () => {
    const m = memoryTracing();
    const llm = createScriptedLlm([{ role: 'assistant', content: 'secret answer' }]);
    const r = await runAgent({
      task: 'confidential task', skillPath: PLAYWRIGHT_CLI_SKILL_PATH, llm, model: 'm', tools: [],
      capture: { mode: 'metadata-only' },
    });

    await m.tracing.flush();
    const everything = m.spans().map((s) => JSON.stringify(s.attributes)).join('\n');
    assert.doesNotMatch(everything, /confidential task|secret answer|Browser Automation with playwright-cli/);
    const gen = byName(m.spans(), /^llm\.call/)[0]!;
    assert.ok((attr(gen, 'langfuse.observation.usage_details') as { input: number }).input > 0);
    assert.ok(r.usage.totalTokens > 0);
    await m.close();
  });

  test('default metadata-only mode omits tool arguments and error details', async () => {
    const m = memoryTracing();
    const llm = createScriptedLlm([
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'fail', arguments: { name: 'private-name', code: 12345, 'private-key': 'value' } }] },
      { role: 'assistant', content: 'done' },
    ]);
    const tool: Tool = {
      definition: { name: 'fail', description: 'x', parameters: { type: 'object' } },
      execute: async () => { throw new Error('confidential-error-detail'); },
    };
    try {
      await runAgent({ task: 'private-task', skillPath: PLAYWRIGHT_CLI_SKILL_PATH, llm, model: 'm', tools: [tool] });
      await m.tracing.flush();
      const everything = m.spans().map((s) => JSON.stringify(s.attributes)).join('\n');
      assert.doesNotMatch(everything, /private-name|private-key|12345|confidential-error-detail|private-task/);
      assert.match(everything, /error details omitted/);
      assert.match(llm.requests[1]!.messages.at(-1)!.content, /confidential-error-detail/);
    } finally {
      await m.close();
    }
  });

  test('full capture applies custom redaction to provider errors', async () => {
    const m = memoryTracing();
    const llm = { async complete(): Promise<never> { throw new Error('private-case-123'); } };
    try {
      await assert.rejects(runAgent({
        task: 't', skillPath: PLAYWRIGHT_CLI_SKILL_PATH, llm, model: 'm', tools: [],
        capture: { mode: 'full', extraPatterns: [/private-case-\d+/g] },
      }), /private-case-123/);
      await m.tracing.flush();
      const everything = m.spans().map((s) => JSON.stringify({ attributes: s.attributes, status: s.status })).join('\n');
      assert.doesNotMatch(everything, /private-case-123/);
      assert.match(everything, /\[REDACTED\]/);
    } finally {
      await m.close();
    }
  });

  test('metadata-only capture keeps provider error text out of OpenTelemetry status', async () => {
    const m = memoryTracing();
    const llm = { async complete(): Promise<never> { throw new Error('confidential-provider-error'); } };
    try {
      await assert.rejects(runAgent({ task: 't', skillPath: PLAYWRIGHT_CLI_SKILL_PATH, llm, model: 'm', tools: [] }),
        /confidential-provider-error/);
      await m.tracing.flush();
      const everything = m.spans().map((s) => JSON.stringify({ attributes: s.attributes, status: s.status })).join('\n');
      assert.doesNotMatch(everything, /confidential-provider-error/);
    } finally {
      await m.close();
    }
  });

  test('metadata-only capture keeps missing skill paths out of trace errors', async () => {
    const m = memoryTracing();
    try {
      await assert.rejects(runAgent({
        task: 't', skillPath: 'confidential-missing-skill.md',
        llm: createScriptedLlm([]), model: 'm', tools: [],
      }));
      await m.tracing.flush();
      const everything = m.spans().map((s) => JSON.stringify({ attributes: s.attributes, status: s.status })).join('\n');
      assert.doesNotMatch(everything, /confidential-missing-skill/);
    } finally {
      await m.close();
    }
  });

  test('tool failures and policy violations become ERROR spans the model can read', async () => {
    const m = memoryTracing();
    const llm = createScriptedLlm([
      {
        role: 'assistant', content: '',
        toolCalls: [
          { id: 'a', name: 'read_skill_guide', arguments: { guide: '../core/locators.md' } },
          { id: 'b', name: 'playwright_cli', arguments: { args: ['run-code', 'async page => {}'] } },
          { id: 'c', name: 'nope', arguments: {} },
        ],
      },
      { role: 'assistant', content: 'gave up' },
    ]);
    await runAgent({ task: 't', skillPath: PLAYWRIGHT_CLI_SKILL_PATH, llm, model: 'm', tools: cliTools });
    await m.tracing.flush();

    const levels = m.spans().filter((s) => s.name.startsWith('tool.')).map((s) => attr(s, 'langfuse.observation.level'));
    assert.deepEqual(levels, ['ERROR', 'ERROR', 'ERROR']);
    const toolMessages = llm.requests[1]!.messages.filter((x) => x.role === 'tool').map((x) => x.content);
    assert.match(toolMessages[0]!, /must be a \.md file inside/);
    assert.match(toolMessages[1]!, /disabled/);
    assert.match(toolMessages[2]!, /Unknown tool/);
    await m.close();
  });
});
