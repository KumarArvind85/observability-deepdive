import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { runAgent } from '../src/agent.js';
import { initTracing } from '../src/instrumentation.js';
import { createScriptedLlm } from '../src/scripted-llm.js';
import { createDryRunExecutor, playwrightCliTools } from '../src/playwright-cli-tools.js';
import { PLAYWRIGHT_CLI_SKILL_PATH, SCRIPT, TASK } from '../examples/playwright-cli-scenario.js';

interface OtlpAttr { key: string; value: Record<string, unknown> }
interface OtlpSpan { name: string; attributes: OtlpAttr[] }

const attrs = (span: OtlpSpan) =>
  Object.fromEntries(span.attributes.map((a) => [a.key, Object.values(a.value)[0]])) as Record<string, string>;

test('exports to Langfuse with trace-level attributes and masked content', async () => {
  const received: Array<{ url?: string; headers: IncomingHttpHeaders; body: Buffer }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const saved = { ...process.env };
  Object.assign(process.env, {
    LANGFUSE_PUBLIC_KEY: 'pk-lf-test',
    LANGFUSE_SECRET_KEY: 'sk-lf-test-secret',
    LANGFUSE_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  });
  const tracing = initTracing({ environment: 'ci' });
  try {
    assert.equal(tracing.exporting, true);
    await runAgent({
      task: `${TASK} (login: password=hunter2hunter2)`,
      skillPath: PLAYWRIGHT_CLI_SKILL_PATH,
      llm: createScriptedLlm(structuredClone(SCRIPT)),
      model: 'scripted',
      tools: (skill) => playwrightCliTools({ skill, exec: createDryRunExecutor() }),
      traceName: 'checkout > pays',
      tags: ['ci'],
      correlation: { runId: 'run-42', testId: 'abc123', project: 'chromium', retry: 1 },
    });
    await tracing.flush();
  } finally {
    await tracing.shutdown();
    process.env = saved;
    await new Promise((resolve) => server.close(resolve));
  }

  assert.ok(received.length > 0, 'spans were exported');
  assert.match(received[0]!.url ?? '', /api\/public\/otel/);
  assert.match(received[0]!.headers.authorization ?? '', /^Basic /);

  const decode = (r: { headers: IncomingHttpHeaders; body: Buffer }) =>
    r.headers['content-encoding'] === 'gzip' ? gunzipSync(r.body).toString('utf8') : r.body.toString('utf8');
  const payloads = received.map(
    (r) => JSON.parse(decode(r)) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> },
  );
  const spans = payloads.flatMap((p) => p.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
  const root = attrs(spans.find((s) => s.name === 'agent.run')!);
  assert.equal(root['session.id'], 'run-42');
  assert.equal(root['langfuse.trace.name'], 'checkout > pays');
  assert.equal(root['langfuse.environment'], 'ci');

  const generation = attrs(spans.find((s) => s.name === 'llm.call #2')!);
  assert.equal(generation['session.id'], 'run-42', 'trace attributes propagate to child spans');
  assert.match(generation['langfuse.trace.metadata.testId'] ?? '', /abc123/);
  assert.match(generation['langfuse.trace.metadata.skill'] ?? '', /playwright-cli/);
  assert.ok(generation['langfuse.observation.usage_details']);

  assert.doesNotMatch(JSON.stringify(spans), /hunter2hunter2/);
});
