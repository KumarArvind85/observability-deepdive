import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { hrTimeToMilliseconds } from '@opentelemetry/core';
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace-base';
import type { RunUsageSummary } from './ledger.js';
import { redactDeep } from './redact.js';

/** One span as written to spans.jsonl: Langfuse attributes decoded into plain fields. */
export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  type: string;
  startTime: string;
  durationMs: number;
  level?: string;
  statusMessage?: string;
  model?: string;
  usage?: Record<string, number>;
  cost?: Record<string, number>;
  input?: unknown;
  output?: unknown;
  metadata: Record<string, unknown>;
  trace: Record<string, unknown>;
}

const OBS = 'langfuse.observation.';
const TRACE_META = 'langfuse.trace.metadata.';

const decode = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

export function toSpanRecord(span: ReadableSpan): SpanRecord {
  const a = span.attributes;
  const metadata: Record<string, unknown> = {};
  const trace: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(a)) {
    if (key.startsWith(`${OBS}metadata.`)) metadata[key.slice(`${OBS}metadata.`.length)] = decode(raw);
    else if (key.startsWith(TRACE_META)) trace[key.slice(TRACE_META.length)] = decode(raw);
  }
  if (a['session.id']) trace.sessionId = a['session.id'];
  if (a['langfuse.trace.name']) trace.name = a['langfuse.trace.name'];
  if (a['langfuse.trace.tags']) trace.tags = a['langfuse.trace.tags'];

  const parent = (span as unknown as { parentSpanContext?: { spanId: string } }).parentSpanContext;
  return {
    traceId: span.spanContext().traceId,
    spanId: span.spanContext().spanId,
    parentSpanId: parent?.spanId,
    name: span.name,
    type: String(a[`${OBS}type`] ?? 'span'),
    startTime: new Date(hrTimeToMilliseconds(span.startTime)).toISOString(),
    durationMs: Math.round(hrTimeToMilliseconds(span.duration)),
    level: a[`${OBS}level`] as string | undefined,
    statusMessage: a[`${OBS}status_message`] as string | undefined,
    model: a[`${OBS}model.name`] as string | undefined,
    usage: decode(a[`${OBS}usage_details`]) as Record<string, number> | undefined,
    cost: decode(a[`${OBS}cost_details`]) as Record<string, number> | undefined,
    input: decode(a[`${OBS}input`]),
    output: decode(a[`${OBS}output`]),
    metadata,
    trace,
  };
}

/**
 * Span processor that keeps finished spans in memory, grouped by trace, so a
 * test can turn its own trace into a local report. Receives exactly what
 * Langfuse receives (already captured/redacted), redacted once more here.
 */
export class LocalTraceCollector implements SpanProcessor {
  private readonly traces = new Map<string, SpanRecord[]>();

  constructor(private readonly maxTraces = 200) {}

  onStart(): void {}

  onEnd(span: ReadableSpan): void {
    const record = redactDeep(toSpanRecord(span)) as SpanRecord;
    const list = this.traces.get(record.traceId) ?? [];
    list.push(record);
    this.traces.set(record.traceId, list);
    // Traces nobody collects (e.g. a crashed test) must not grow memory forever.
    if (this.traces.size > this.maxTraces) this.traces.delete(this.traces.keys().next().value!);
  }

  /** Returns and forgets the spans of one trace, in start order. */
  take(traceId: string): SpanRecord[] {
    const list = this.traces.get(traceId) ?? [];
    this.traces.delete(traceId);
    return list.sort((x, y) => x.startTime.localeCompare(y.startTime));
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    this.traces.clear();
    return Promise.resolve();
  }
}

// ---------- rendering ----------

const n = (v: number | undefined) => (v ?? 0).toLocaleString('en-US');
const usd = (v: number | undefined) => (v === undefined ? '–' : `$${v.toFixed(v < 0.01 ? 6 : 4)}`);
const cell = (s: unknown) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

const looksNumeric = (v: unknown) => /^[\d$–][\d,.$ ms%()+a-z–-]*$/i.test(String(v ?? '')) && !/[a-z]{3,}/i.test(String(v));

function table(header: string[], rows: unknown[][]): string {
  // Right-align a column only when every cell in it is a number, amount or dash.
  const right = header.map((_, i) => rows.length > 0 && rows.every((r) => looksNumeric(r[i])));
  const text = [header, ...rows.map((r) => header.map((_, i) => cell(r[i])))];
  // Padded so the table also reads well as plain text (the Playwright HTML report shows it raw).
  const width = header.map((_, i) => Math.max(3, ...text.map((r) => String(r[i] ?? '').length)));
  const line = (r: unknown[]) =>
    `| ${r.map((c, i) => (right[i] ? String(c).padStart(width[i]!) : String(c).padEnd(width[i]!))).join(' | ')} |`;
  const rule = `|${width.map((w, i) => (right[i] ? `${'-'.repeat(w + 1)}:` : '-'.repeat(w + 2))).join('|')}|`;
  return [line(header), rule, ...text.slice(1).map(line)].join('\n');
}

type Segment = { kind: string; tokens: number };
const KIND_COLUMNS: Array<[string, string[]]> = [
  ['system', ['system']],
  ['skill', ['skill']],
  ['tools', ['tool_definition']],
  ['user', ['user']],
  ['asst', ['assistant_text', 'tool_call']],
  ['results', ['tool_result']],
];

const callCost = (s: SpanRecord): number | undefined =>
  s.cost?.total ?? (s.metadata.localCost as { usd?: number } | undefined)?.usd;

export interface TraceReport {
  title: string;
  traceId: string;
  status: 'ok' | 'error';
  durationMs: number;
  skill?: string;
  skillVersion?: string;
  models: string[];
  usage?: RunUsageSummary;
  markdown: string;
}

/** Human-readable report for one agent run. `spans.jsonl` holds the full context. */
export function renderTraceReport(spans: SpanRecord[], title?: string): TraceReport {
  const root = spans.find((s) => !s.parentSpanId) ?? spans[0];
  if (!root) throw new Error('renderTraceReport: trace has no spans');
  const usage = root.metadata.usage as RunUsageSummary | undefined;
  const generations = spans.filter((s) => s.type === 'generation');
  const skill = spans.find((s) => s.name === 'skill.load');
  const models = [...new Set(generations.map((g) => g.model).filter((m): m is string => Boolean(m)))];
  const failed = spans.filter((s) => s.level === 'ERROR');
  const name = title ?? String(root.trace.name ?? root.name);

  const lines: string[] = [`# ${name}`, ''];
  lines.push(
    `- **status**: ${failed.length ? `ERROR in ${failed[0]!.name}: ${String(failed[0]!.statusMessage ?? '').slice(0, 200)}` : 'ok'}`,
    `- **skill**: ${skill ? `${skill.metadata.skill}@${skill.metadata.version}` : '–'}${skill?.metadata.path ? ` (\`${skill.metadata.path}\`)` : ''}`,
    `- **model(s)**: ${models.join(', ') || '–'}`,
    `- **duration**: ${n(root.durationMs)} ms, started ${root.startTime}`,
    `- **trace id**: \`${root.traceId}\` (session \`${root.trace.sessionId ?? '–'}\`)`,
    '',
  );

  if (usage) {
    lines.push('## Totals', '');
    if (usage.unreportedUsageCalls) {
      lines.push(`Provider usage was unavailable for ${usage.unreportedUsageCalls} call(s); totals and attributions are incomplete.`, '');
    }
    if (usage.callsWithCachedInputUsage !== undefined && usage.callsWithCachedInputUsage < usage.llmCalls) {
      lines.push('Cached input token totals are unavailable or incomplete.', '');
    }
    lines.push(
      table(
        ['LLM calls', 'input tok', 'output tok', 'total tok', 'cached in', 'cost (USD)'],
        [[
          usage.llmCalls,
          usage.llmCalls > (usage.unreportedUsageCalls ?? 0) ? n(usage.inputTokens) : '–',
          usage.llmCalls > (usage.unreportedUsageCalls ?? 0) ? n(usage.outputTokens) : '–',
          usage.llmCalls > (usage.unreportedUsageCalls ?? 0) ? n(usage.totalTokens) : '–',
          (usage.callsWithCachedInputUsage ?? 0) > 0 ? n(usage.cachedInputTokens) : '–',
          usd(usage.llmCalls > usage.unpricedCalls ? usage.costUsd : undefined) +
            (usage.unpricedCalls ? ` (+${usage.unpricedCalls} unpriced call(s))` : ''),
        ]],
      ),
      '',
    );
  }

  const showModel = models.length > 1;
  lines.push('## Context window per model call', '');
  lines.push(
    '`in`/`out` are provider-reported tokens. The columns after `ms` split `in` by what was in the context',
    '(estimate scaled to the reported total). `↳` marks a model call made inside a tool.',
    '',
  );
  lines.push(
    table(
      ['call', ...(showModel ? ['model'] : []), 'in', 'out', 'cost', 'ms', ...KIND_COLUMNS.map(([label]) => label)],
      generations.map((g) => {
        const segments = ((g.metadata.contextWindow as { segments?: Segment[] } | undefined)?.segments ?? []);
        const byKind = (kinds: string[]) => segments.filter((s) => kinds.includes(s.kind)).reduce((t, s) => t + s.tokens, 0);
        const insideTool = g.metadata.insideTool as string | undefined;
        // A failed call has no provider usage; show "–" rather than zeros.
        const has = g.usage !== undefined;
        return [
          insideTool ? `↳ ${insideTool}` : g.name.replace(/^llm\.call /, ''),
          ...(showModel ? [g.model] : []),
          has ? n(g.usage?.input) : '–',
          has ? n(g.usage?.output) : '–',
          usd(callCost(g)),
          g.metadata.latencyMs ?? g.durationMs,
          ...KIND_COLUMNS.map(([, kinds]) => (has && segments.length ? n(byKind(kinds)) : '–')),
        ];
      }),
    ),
    '',
  );

  if (usage && Object.keys(usage.byTool).length) {
    lines.push('## Tokens by tool', '');
    lines.push(
      'Estimates. `schema`: tool definition across all requests. `args`: output tokens the model wrote to call it.',
      '`result 1st`: its results when first sent. `result all`: including re-sends as history.',
      '`nested`: real tokens of model calls made inside the tool. `total` = schema + args + result all + nested.',
      '',
    );
    lines.push(
      table(
        ['tool', 'calls', 'schema', 'args', 'result 1st', 'result all', 'nested', 'total'],
        Object.entries(usage.byTool)
          .sort(([, a], [, b]) => b.attributedTokens - a.attributedTokens)
          .map(([tool, t]) => [
            tool,
            t.calls,
            n(t.definitionTokensBilled),
            n(t.argumentTokens),
            n(t.resultTokensFirstSent),
            n(t.resultTokensBilled),
            n(t.nestedLlm.totalTokens),
            n(t.attributedTokens),
          ]),
      ),
      '',
    );
  }

  if (usage && Object.keys(usage.bySkill).length) {
    lines.push('## Tokens by skill', '');
    lines.push(
      table(
        ['skill', 'first request', 'requests carrying it', 'all requests'],
        Object.entries(usage.bySkill).map(([s, v]) => [s, n(v.firstRequestTokens), v.requestsIncluded, n(v.billedInputTokens)]),
      ),
      '',
    );
  }

  lines.push('## Timeline', '', '```');
  const children = (id: string) => spans.filter((s) => s.parentSpanId === id);
  const describe = (s: SpanRecord) => {
    const bits = [`${n(s.durationMs)} ms`];
    if (s.usage?.total !== undefined) bits.push(`${n(s.usage.total)} tok`);
    const c = callCost(s);
    if (c !== undefined) bits.push(usd(c));
    if (s.type === 'tool') bits.push(JSON.stringify(s.input ?? {}).slice(0, 80));
    if (s.metadata.mcp === true) bits.push('MCP');
    if (s.level === 'ERROR') bits.push(`ERROR ${String(s.statusMessage ?? '').slice(0, 80)}`);
    return `${s.name}  ${bits.join('  ')}`;
  };
  const walk = (s: SpanRecord, prefix: string, last: boolean, top: boolean) => {
    lines.push(top ? describe(s) : `${prefix}${last ? '└─ ' : '├─ '}${describe(s)}`);
    const kids = children(s.spanId);
    kids.forEach((k, i) => walk(k, top ? '' : `${prefix}${last ? '   ' : '│  '}`, i === kids.length - 1, false));
  };
  walk(root, '', true, true);
  lines.push('```', '', 'Full requests, responses and tool I/O (redacted): `spans.jsonl` next to this file (`agent-spans.jsonl` in the Playwright report).', '');

  return {
    title: name,
    traceId: root.traceId,
    status: failed.length ? 'error' : 'ok',
    durationMs: root.durationMs,
    skill: skill?.metadata.skill as string | undefined,
    skillVersion: skill?.metadata.version as string | undefined,
    models,
    usage,
    markdown: lines.join('\n'),
  };
}

// ---------- files ----------

const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'run';

export const toJsonl = (spans: SpanRecord[]) => spans.map((s) => JSON.stringify(s)).join('\n') + '\n';

/** Writes report.md, usage.json and spans.jsonl to `<runDir>/<title>-<trace>/`. Returns that folder. */
export async function writeTraceReport(runDir: string, report: TraceReport, spans: SpanRecord[]): Promise<string> {
  const dir = join(runDir, `${slug(report.title)}-${report.traceId.slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  const { markdown, ...summary } = report;
  await Promise.all([
    writeFile(join(dir, 'report.md'), markdown),
    writeFile(join(dir, 'usage.json'), JSON.stringify(summary, null, 2)),
    writeFile(join(dir, 'spans.jsonl'), toJsonl(spans)),
  ]);
  return dir;
}

/** Aggregates every `usage.json` under a run folder into `<runDir>/summary.md`. */
export async function writeRunSummary(runDir: string): Promise<string | undefined> {
  const entries = await readdir(runDir, { withFileTypes: true }).catch(() => []);
  const reports: Array<Omit<TraceReport, 'markdown'> & { dir: string }> = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const raw = await readFile(join(runDir, e.name, 'usage.json'), 'utf8').catch(() => undefined);
    if (raw) reports.push({ ...(JSON.parse(raw) as Omit<TraceReport, 'markdown'>), dir: e.name });
  }
  if (!reports.length) return undefined;

  const total = (f: (u: RunUsageSummary) => number) => reports.reduce((t, r) => t + (r.usage ? f(r.usage) : 0), 0);
  const topTool = (u?: RunUsageSummary) =>
    Object.entries(u?.byTool ?? {}).sort(([, a], [, b]) => b.attributedTokens - a.attributedTokens)[0]?.[0] ?? '–';
  const unpriced = total((u) => u.unpricedCalls);
  const missingUsage = total((u) => u.unreportedUsageCalls ?? 0);
  const calls = total((u) => u.llmCalls);
  const tokens = (u: RunUsageSummary | undefined, value: number | undefined) =>
    u && u.llmCalls > (u.unreportedUsageCalls ?? 0) ? n(value) : '–';

  const md = [
    `# Agent token report: ${runDir.split(/[\\/]/).pop()}`,
    '',
    `${reports.length} agent run(s) · ${n(calls)} LLM calls · ${calls > missingUsage ? n(total((u) => u.totalTokens)) : '–'} tokens · ${usd(calls > unpriced ? total((u) => u.costUsd) : undefined)}` +
      (unpriced ? ` (+${unpriced} unpriced call(s))` : ''),
    ...(missingUsage ? [`Provider usage was unavailable for ${missingUsage} call(s); totals are incomplete.`, ''] : []),
    '',
    table(
      ['run', 'status', 'skill', 'model(s)', 'LLM calls', 'input', 'output', 'total', 'cost', 'most expensive tool', 'report'],
      reports
        .sort((a, b) => (b.usage?.totalTokens ?? 0) - (a.usage?.totalTokens ?? 0))
        .map((r) => [
          r.title,
          r.status,
          r.skill ? `${r.skill}@${r.skillVersion}` : '–',
          r.models.join(', '),
          r.usage?.llmCalls,
          tokens(r.usage, r.usage?.inputTokens),
          tokens(r.usage, r.usage?.outputTokens),
          tokens(r.usage, r.usage?.totalTokens),
          usd(r.usage && r.usage.llmCalls > r.usage.unpricedCalls ? r.usage.costUsd : undefined),
          topTool(r.usage),
          `[report](${relative(runDir, join(runDir, r.dir, 'report.md')).replace(/\\/g, '/')})`,
        ]),
    ),
    '',
  ].join('\n');

  const path = join(runDir, 'summary.md');
  await writeFile(path, md);
  return path;
}

/** Folder for this run's reports, or undefined when local reports are turned off (OBS_REPORT_DIR=off). */
export function runReportDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = env.OBS_REPORT_DIR ?? 'reports';
  if (root === 'off') return undefined;
  return join(root, env.OBS_RUN_ID ?? 'local');
}
