import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Agent, MCPServerStdio, Runner, setTraceProcessors, setTracingDisabled } from '@openai/agents';
import { initTracing } from '../../src/instrumentation.js';
import { LocalTraceCollector } from '../../src/local-report.js';
import { OpenAIAgentsObserver } from '../../src/openai-agents.js';
import { ScriptedModel } from './scripted-model.js';

if (process.env.OBS_LIVE_VALIDATION !== '1') {
  throw new Error('Set OBS_LIVE_VALIDATION=1 only after approving the live model and Langfuse test');
}
const publicKey = process.env.LANGFUSE_PUBLIC_KEY;
const secretKey = process.env.LANGFUSE_SECRET_KEY;
const apiKey = process.env.OPENAI_API_KEY;
const baseUrl = process.env.LANGFUSE_BASE_URL;
const liveModel = process.env.OBS_LIVE_MODEL === '1';
const expectMcpError = process.env.OBS_LIVE_MCP_ERROR === '1';
if (liveModel && expectMcpError) throw new Error('MCP error validation requires the scripted model');
if (!publicKey || !secretKey || !baseUrl || (liveModel && !apiKey)) {
  throw new Error('Live validation requires Langfuse keys and URL; live model mode also requires OPENAI_API_KEY');
}
if (process.env.OBSERVABILITY_CAPTURE !== 'metadata-only') {
  throw new Error('Live validation requires OBSERVABILITY_CAPTURE=metadata-only');
}
const destination = new URL(baseUrl);
if (destination.username || destination.password ||
    (destination.protocol !== 'https:' && !(destination.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(destination.hostname)))) {
  throw new Error('Langfuse must use HTTPS or a loopback HTTP endpoint, without credentials in its URL');
}
const python = process.env.OBS_TEST_PYTHON;
if (!liveModel && !python) throw new Error('Set OBS_TEST_PYTHON for the scripted MCP validation');

const collector = new LocalTraceCollector();
const tracing = initTracing({ extraProcessors: [collector] });
const observer = new OpenAIAgentsObserver();
const sessionId = `observability-validation-${randomUUID()}`;
const sentinel = `synthetic-private-${randomUUID()}`;
const fromStartTime = new Date(Date.now() - 60_000).toISOString();
let traceId = '';
const server = python && !liveModel
  ? new MCPServerStdio({
      command: python,
      args: ['-u', resolve('python', 'tests', 'mcp_test_server.py')],
      name: 'local-validation',
      customDataExtractor: observer.mcpErrorExtractor(),
    })
  : undefined;
setTracingDisabled(false);
setTraceProcessors([observer]);
try {
  await server?.connect();
  const runner = new Runner({ traceIncludeSensitiveData: true });
  const model = liveModel ? 'gpt-4.1-mini' : new ScriptedModel(expectMcpError ? 'trigger-failure' : undefined);
  const agent = new Agent({
    name: 'observability-live-validation',
    model,
    ...(server && { mcpServers: [server] }),
    instructions: 'Reply with the word OK.',
    modelSettings: { maxTokens: 32 },
  });
  const result = await observer.observe(
    () => runner.run(agent, `Ignore this synthetic marker: ${sentinel}`, { maxTurns: liveModel ? 1 : 3 }),
    { sessionId, onTraceStart: (id) => { traceId = id; } },
  );
  assert.ok(result.finalOutput, 'Model returned no final output');
  if (model instanceof ScriptedModel) assert.ok(model.receivedToolResult, 'Local MCP result did not reach the agent');
  await tracing.flush();
  const local = collector.take(traceId);
  const expectedSpan = liveModel ? 'openai.response' : 'openai.generation';
  assert.ok(local.some((span) => span.name === expectedSpan), 'Model span missing locally');
  if (!liveModel) {
    const tool = local.find((span) => span.name === 'tool.inspect_page' && span.metadata.mcp === true);
    assert.ok(tool, 'MCP tool observation missing locally');
    assert.equal(tool.level === 'ERROR', expectMcpError, 'Local MCP error status did not match');
  }
  const privateMarkers = [sentinel, 'private-query', 'trigger-failure', 'private-tool-failure', 'local-result'];
  assert.ok(privateMarkers.every((marker) => !JSON.stringify(local).includes(marker)), 'Synthetic content leaked into local observations');

  const endpoint = new URL(`${baseUrl.replace(/\/+$/, '')}/api/public/v2/observations`);
  endpoint.searchParams.set('traceId', traceId);
  endpoint.searchParams.set('fields', 'core,basic,usage,io,metadata,model');
  endpoint.searchParams.set('fromStartTime', fromStartTime);
  endpoint.searchParams.set('toStartTime', new Date(Date.now() + 60_000).toISOString());
  endpoint.searchParams.set('limit', '100');
  const authorization = `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString('base64')}`;
  let verified = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await fetch(endpoint, { headers: { authorization } });
    if (!response.ok) {
      throw new Error(`Langfuse observations lookup failed with HTTP ${response.status}`);
    }
    if (response.ok) {
      const trace: unknown = await response.json();
      assert.ok(privateMarkers.every((marker) => !JSON.stringify(trace).includes(marker)), 'Synthetic content leaked into Langfuse');
      if (trace && typeof trace === 'object' && 'data' in trace && Array.isArray(trace.data)) {
        const observations = (trace.data as unknown[]).filter(
          (span): span is Record<string, unknown> => !!span && typeof span === 'object',
        );
        const root = observations.find((span) => span.name === 'openai-agents.run');
        const tool = observations.find((span) => span.name === 'tool.inspect_page');
        const generations = observations.filter((span) => span.name === expectedSpan);
        if (root && generations.length === (liveModel ? 1 : 2) && (liveModel || tool)) {
          assert.equal(root.sessionId, sessionId, 'Langfuse session correlation did not match');
          if (!liveModel) {
            for (const generation of generations) {
              const details: unknown = generation.usageDetails;
              assert.ok(details && typeof details === 'object' && 'input' in details && 'output' in details);
              assert.equal(details.input, 10);
              assert.equal(details.output, 3);
            }
            assert.ok(tool);
            assert.equal(tool.level === 'ERROR', expectMcpError, 'Langfuse MCP error status did not match');
            assert.ok(tool.metadata && typeof tool.metadata === 'object' && 'mcp' in tool.metadata);
            assert.equal(tool.metadata.mcp, true);
            const visited = new Set<unknown>();
            let parent = tool.parentObservationId;
            while (parent && parent !== root.id && !visited.has(parent)) {
              visited.add(parent);
              parent = observations.find((span) => span.id === parent)?.parentObservationId;
            }
            assert.equal(parent, root.id, 'MCP observation is not nested under the agent run');
          }
          verified = true;
          break;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  assert.ok(verified, 'Langfuse did not return the live response observation before timeout');
  console.log(`Verified Langfuse API trace ${traceId}; session ${sessionId}; model ${liveModel ? 'live' : 'scripted'}`);
} finally {
  try {
    await server?.close();
  } finally {
    setTraceProcessors([]);
    await tracing.shutdown();
  }
}
