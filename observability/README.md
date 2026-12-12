# Skill observability (Langfuse + TypeScript)

Traces what an agent actually did when it ran under a `SKILL.md` skill:

- **The complete context window** sent on every model call (base prompt, the injected skill, tool definitions, history, tool results).
- **Tokens** per call, as reported by the provider.
- **Who consumed them**: how many tokens the skill itself costs, and what each tool costs (its schema, the arguments the model wrote, its result, and any model call made *inside* the tool).
- **Which exact skill file** was loaded (path, version, sha256, git commit).
- **Correlation** to the Playwright test and CI run.

Playwright only executes browser actions. The agent runtime builds the context and calls the model, so that is what is instrumented, at the LLM-client boundary.

## Quick start

```bash
cd observability
npm install
npm run demo          # offline: scripted model + dry-run playwright-cli, prints the token report
npm test              # span structure, token reconciliation, redaction, Langfuse export payload
npm run e2e           # example specs; token report attached in the HTML report + reports/<run>/summary.md
npx playwright show-report
npm run docs:pdf      # regenerates docs/skill-observability-guide.pdf from docs/guide.html
```

To send traces to Langfuse, copy `.env.example` to `.env` and fill in the keys (`.env` is git-ignored). `npm run demo` and `npm run e2e` load it automatically; `npm test` deliberately does not, so tests never hit the real project. You can also set the variables in your shell or CI secrets:

```bash
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
LANGFUSE_BASE_URL=https://cloud.langfuse.com   # or your self-hosted URL
```

Without keys nothing is exported and a warning is printed. Behind a TLS-intercepting proxy, export fails with `unable to get local issuer certificate`; set `NODE_USE_SYSTEM_CA=1` (or `NODE_EXTRA_CA_CERTS=<path>`) to trust your OS certificates. For a real model, put `OPENAI_API_KEY` in `.env`, install the CLI once (`npm i -g @playwright/cli`, then `playwright-cli install-browser`), and run:

```bash
npm run demo:live                 # real model + real browser, prints the token report
$env:OBS_LIVE = "1"; npm run e2e  # also runs the live specs (PowerShell); the scripted spec always runs
```

Live specs are skipped unless `OBS_LIVE=1` and `OPENAI_API_KEY` are both set, so `npm run e2e` never spends tokens by accident. `OPENAI_MODEL` selects the model (default `gpt-4.1-mini`).

## Generate and view the results (step by step)

Run everything from the `observability` folder.

### 1. One-time setup

```powershell
cd observability
npm install
npx playwright install chromium     # browser for the HTML report viewer and the PDF build
copy .env.example .env              # optional: Langfuse keys, OpenAI key (bash: cp .env.example .env)
```

Without a `.env` everything still works offline; traces just aren't sent to Langfuse.

### 2. Generate a run

| Command | What runs | Model | Cost |
|---|---|---|---|
| `npm run e2e` | Playwright specs in `examples/` (live specs skipped) | Scripted, offline | Illustrative only |
| `$env:OBS_LIVE="1"; npm run e2e` | Also the two live specs (PowerShell; bash: `OBS_LIVE=1 npm run e2e`) | Real OpenAI + real browser | Real, needs API credit |
| `npm run demo` | One agent run outside Playwright Test, prints the report to the console | Scripted | Illustrative only |
| `npm run demo:live` | Same with a real model and browser | Real OpenAI | Real |

At the end of `npm run e2e` you'll see:

```
[observability] token report: …\observability\reports\local-20261211-170511\summary.md
  1 passed (3.1s)
```

To name the run yourself (it also becomes the Langfuse session), set `OBS_RUN_ID` first, e.g. `$env:OBS_RUN_ID="checkout-baseline"`.

### 3. View it in the Playwright HTML report

```powershell
npx playwright show-report      # opens http://localhost:9323; Ctrl+C to stop
```

1. Click a test, e.g. **opens the search dialog**.
2. **Annotations** at the top: `langfuse-trace` is the trace id (search for it in Langfuse); `agent-report` is the path of the same report on disk.
3. Scroll to **Attachments** and expand **`agent-report.md`**. It shows, in this order:
   - **Summary**: status (or the error, e.g. a 429), skill and version, model, **total duration**, trace id.
   - **Totals**: LLM calls, input/output/total/cached tokens, **cost (USD)**.
   - **Context window per model call**: for each call, `in`/`out` tokens, cost, **latency (`ms`)**, and how the input tokens split into `system`, `skill`, `tools` (definitions), `user`, `asst` (history) and `results` (tool results). `↳ <tool>` rows are model calls made inside a tool.
   - **Tokens by tool**: per tool, calls, `schema`, `args`, `result 1st`, `result all` (including re-sends as history), `nested` (its own model calls) and `total`.
   - **Tokens by skill**: the skill's size in the first request, how many requests carried it, and the total over all requests.
   - **Timeline**: the span tree with the **duration of every step** (skill load, each model call, each tool call), tokens and cost per call, tool arguments, and errors.
4. Expand **`agent-usage.json`** for the same numbers as JSON (fields explained in section 8 of the [guide PDF](docs/skill-observability-guide.pdf)).
5. Click **`agent-spans.jsonl`** to download every span: the full request (all messages + tool definitions) and response of each model call, tool input/output, usage, cost and duration.

### 4. View it as local files

Open `reports/<run-id>/summary.md` (in VS Code: `Ctrl+Shift+V` for a formatted preview). It lists every agent run of that test run, most expensive first, with tokens, cost, the most expensive tool, and a link to each run's `report.md`. Each run folder also has `usage.json` and `spans.jsonl`. A new folder is created per run, so older runs are kept; `playwright-report/` is overwritten each time.

Query tokens, latency and cost of one run from the terminal (PowerShell):

```powershell
Get-Content reports\<run-id>\<test-folder>\spans.jsonl | ConvertFrom-Json |
  Select-Object name, type, durationMs, @{n='in';e={$_.usage.input}}, @{n='out';e={$_.usage.output}},
                @{n='usd';e={ if ($_.cost) { $_.cost.total } else { $_.metadata.localCost.usd } }} |
  Format-Table -AutoSize
```

```
name                                      type       durationMs   in out usd
agent.run                                 agent             463
skill.load                                span              386
llm.call #1                               generation         17 2931  64 0.0012748
tool.read_skill_guide                     tool                5
llm.call #2                               generation         16 6464  26 0.0026272
llm.call (inside summarize_page_snapshot) generation          1  253  13 0.000122
…
```

### 5. View it in Langfuse (if keys are set)

1. Open your Langfuse project → **Tracing**. Filter **Is Root Observation = true** to get one row per agent run, with name, latency, tokens and cost columns. Or open **Sessions** → your run id (`OBS_RUN_ID`) to see all tests of one run together.
2. Click a trace. The left side is the tree (`agent.run` → `skill.load`, `llm.call #N`, `tool.*`); each node shows its latency and, for model calls, tokens. **Timeline** shows the same tree as a latency waterfall.
3. Click an **`llm.call`**:
   - **Input**: the complete context window that was sent (messages and tool definitions).
   - **Output**: the model's reply, including tool calls.
   - Header: model, latency, input/output tokens and cost.
   - **Metadata → `contextWindow.segments`**: how the input tokens split by part; `latencyMs`, `finishReason`.
4. Click a **`tool.*`** span for arguments, result and `durationMs`; **`skill.load`** for path, version, sha256 and git commit.
5. Click **`agent.run`** → **Metadata → `usage`** for the per-skill and per-tool totals (the same object as `agent-usage.json`).
6. Use the filters (**Tags**, **Trace Name**, **Metadata** such as `skill`, `testId`, `retry`) to narrow down, and **Dashboards** to chart tokens, cost and latency over time.

Traces can take 10–30 seconds to appear. Failed calls show as `ERROR` with the provider's message.

### Where to find each metric

| Metric | HTML report (`agent-report.md`) | `agent-usage.json` | `spans.jsonl` | Langfuse |
|---|---|---|---|---|
| Total tokens and cost of a run | Totals | `usage.totalTokens`, `usage.costUsd` | sum over `generation` spans | trace header |
| Tokens and cost per model call | Context window table (`in`, `out`, `cost`) | – | `usage`, `cost` / `metadata.localCost` | each `llm.call` |
| Latency per model call | Context window table (`ms`), Timeline | – | `durationMs`, `metadata.latencyMs` | each `llm.call`, Timeline view |
| Latency per tool call | Timeline | – | `durationMs` on `tool.*` | each `tool.*` |
| Run duration | Summary (`duration`) | `durationMs` | `durationMs` on `agent.run` | trace latency |
| Complete context window | – (download `agent-spans.jsonl`) | – | `input` of `generation` spans | `llm.call` → Input |
| Context split (skill / tools / history / results) | Context window table | `usage.inputByKind` | `metadata.contextWindow.segments` | `llm.call` → Metadata |
| Tokens per tool (incl. nested model calls) | Tokens by tool | `usage.byTool` | – | `agent.run` → Metadata → `usage` |
| Tokens per skill | Tokens by skill | `usage.bySkill` | – | `agent.run` → Metadata → `usage` |
| Skill version / hash | Summary | `skill`, `skillVersion` | `skill.load` metadata | `skill.load`, trace metadata |
| Errors | Summary status, Timeline | `status` | `level`, `statusMessage` | `ERROR` observations |

Token totals and per-call usage are exact (provider-reported). The splits by part, tool and skill are estimates scaled to those totals; see [What is exact and what is an estimate](#what-is-exact-and-what-is-an-estimate).

## Workflow: sequence of events

```mermaid
sequenceDiagram
  participant T as Playwright test (fixture)
  participant A as runAgent
  participant S as skill.load
  participant L as LLM client (traced)
  participant X as Tool (traced)
  participant LF as Langfuse

  T->>A: agentRun({task, skillPath}) + testId/runId/retry
  A->>A: propagateAttributes(session=runId, traceName, tags, metadata)
  A->>S: load playwright-cli/SKILL.md
  S-->>A: body + {name, version, sha256, tokens}
  A->>A: messages = [system, SKILL.md body, user task]
  loop until no tool calls
    A->>L: complete({messages, tools})
    L->>L: split request into segments (skill, tool defs, history, results)
    L-->>A: reply + provider usage
    L->>L: scale segment estimates to provider total, record generation
    opt reply has tool calls
      A->>X: execute (tool span)
      X-->>L: (optional) nested model call, child generation of the tool span
      X-->>A: result text, appended to messages
    end
  end
  A->>A: ledger.summary() on the root span
  T->>LF: flush() when the test ends
```

Resulting trace (one per agent run; the Playwright run id is the Langfuse *session*):

```
agent.run                              input: task · output: answer · metadata.usage = run report
├─ skill.load                          path, version, sha256, gitCommit, bytes, estimatedTokens
├─ llm.call #1  (generation)           input: FULL messages + tool definitions · usageDetails · contextWindow
├─ tool.read_skill_guide               args, result, durationMs, resultTokensEstimated
├─ tool.playwright_cli                 args, result, durationMs
├─ llm.call #2
├─ tool.summarize_page_snapshot
│  └─ llm.call (inside summarize_page_snapshot)   its own real usage
├─ llm.call #3
├─ tool.playwright_cli
└─ llm.call #4  (final answer)
```

## Walkthrough: `playwright-cli/SKILL.md`

The scenario lives in [`examples/playwright-cli-scenario.ts`](examples/playwright-cli-scenario.ts): *"Open https://playwright.dev and open the search dialog."* The agent is given three tools from [`src/playwright-cli-tools.ts`](src/playwright-cli-tools.ts):

| Tool | What it does | Uses LLM tokens itself? |
|---|---|---|
| `playwright_cli` | Runs one allow-listed `playwright-cli` command | No. Only its arguments (output side) and result (input side) cost tokens in the surrounding requests |
| `read_skill_guide` | Reads a guide from the skill folder (e.g. `core-commands.md`) | No, but a large result is re-sent on every later request |
| `summarize_page_snapshot` | Takes a snapshot and has a small model extract the relevant refs | **Yes**, one nested model call |

**1. Load the skill** (`skill.load`). [`loadSkill`](src/skill.ts) reads `skills/playwright-cli/SKILL.md`, parses the frontmatter, hashes the file and records `{name, path, version, sha256, gitCommit, bytes, estimatedTokens}`. That file has no `version` in its frontmatter, so the version is the first 12 hex chars of the hash; a skill with `version` or `metadata.version` in its frontmatter uses that. From here on, every span in the trace carries `skill`, `skillVersion` and `skillSha256`, so you can filter traces by the exact skill revision in Langfuse.

**2. Assemble the context.** [`runAgent`](src/agent.ts) builds `[base system prompt, skill body, user task]`. The skill message is tagged with an observability-only `origin.skill` label (never sent to the provider) so its tokens can be attributed later.

**3. Each model call becomes a generation.** [`withLangfuseGeneration`](src/llm.ts) wraps the client. It records the request *after* everything is assembled, so `input` is exactly what was sent: all messages and all tool definitions. After the reply it stores provider-reported `usageDetails` (`input`, `output`, `total`, plus cached/reasoning when reported) and `metadata.contextWindow`, a segment list like:

```
skill: playwright-cli@ebaebe6661d8   2690 tokens
tool definition: playwright_cli        268
tool result: read_skill_guide #4      3246
...                                  (sums to the provider-reported input tokens)
```

**4. Each tool call becomes a `tool.*` span.** [`executeToolCall`](src/tools.ts) records arguments, result, duration and `resultTokensEstimated`. A failing or disallowed call (unknown tool, `run-code` without opt-in, a guide path outside the skill folder) is an `ERROR` span *and* is returned to the model as text so it can recover.

**5. Nested model calls stay attributable.** `summarize_page_snapshot` calls `ctx.llm`, the same traced client. Because it runs inside the tool span, the call shows up as a child generation with its own usage, and the ledger books it under that tool as `nestedLlm`.

**6. The run report** is written to the root span's `metadata.usage` (and printed by the demo). With the scripted demo (numbers shift when `SKILL.md` changes):

```
provider-reported: 5 LLM calls, in=22710 out=151 total=22861

per skill            firstRequestTokens  billedInputTokens  requestsIncluded
playwright-cli       2690                20579              4

per tool                 calls  definition  arguments  resultFirstSent  resultBilled  nestedLlmTotal  attributed
playwright_cli           2      268         51         245              720           0               1039
read_skill_guide         1      216         20         3246             9769          0               10005
summarize_page_snapshot  1      272         26         12               23            266             587
```

How to read it:

- The skill costs 2,690 tokens once, but **20,579 billed** because it stays in the context for 4 requests.
- `read_skill_guide` is the expensive tool: a 3,246-token guide, re-sent as history on 3 later requests (9,769). Loading a big guide early is what drives cost.
- `playwright_cli` has no tokens of its own; the 1,039 are its schema, the arguments the model wrote and its results as history.
- `summarize_page_snapshot` spent 266 tokens in its own nested call and kept the raw snapshot out of the main context (its result is 12 tokens).

## What is exact and what is an estimate

| Figure | Source |
|---|---|
| `usageDetails`, run totals (`inputTokens`, `outputTokens`, `totalTokens`), nested call usage | **Provider-reported. Exact.** |
| Per-segment, per-skill and per-tool splits | **Estimate**: local tokenizer (`js-tiktoken`, `o200k_base`) scaled so the segments sum to the provider total. `contextWindow.calibrationFactor` shows how far the estimate was off |
| Cost | Langfuse prices generations from `model` + usage. For models it doesn't know, the optional price table in [`src/pricing.ts`](src/pricing.ts) sends `costDetails` instead (see below) |

Things to keep in mind:

- The context is what **your application sent** to the model client. It cannot show provider-internal instructions or hidden processing.
- Providers report usage per request, not per skill or tool. The splits are attributions, not measurements. Don't add them to the run total: skill and tool views overlap (a skill guide read by `read_skill_guide` counts under both), and nested calls are already in the totals.
- Tool *results* are billed again on every later request as history; `resultTokensFirstSent` vs `resultTokensBilled` separates the two.
- The tokenizer is exact for current OpenAI models and approximate for others.
- Prompt caching: `input_cached_tokens` is recorded when the provider reports it, but the splits do not model cache discounts.

## Cost for models Langfuse doesn't know

Real OpenAI models (e.g. `gpt-4.1-mini`) are priced by Langfuse automatically. Unknown models (the offline `scripted-*` demo model, private deployments) show no cost, so `runAgent` accepts a price table:

```ts
await runAgent({
  ...,
  pricing: [{ match: /^my-private-model/, inputPerMillion: 0.5, outputPerMillion: 2, cachedInputPerMillion: 0.1 }],
});
```

- Only listed models get `costDetails` (USD), and Langfuse then uses it instead of inferring a price. Unlisted models are left to Langfuse, so you never double-price.
- Passing `pricing` replaces the default table. The default lists only `scripted-*` at gpt-4.1-mini-like **illustrative** rates, so the offline demo shows a cost; that is not real spend.
- For the local report only, known OpenAI models (`gpt-4.1`, `-mini`, `-nano`) are also priced from `REFERENCE_PRICES` in [`src/pricing.ts`](src/pricing.ts). That cost is never sent to Langfuse. Cached input is charged at the full input rate there, so it can read slightly high; update the table when list prices change.
- `result.usage.costUsd` (and the root span's `metadata.usage.costUsd`) sums both sources; calls to models in neither table are counted in `unpricedCalls`.
- Alternatively, define the model once in Langfuse under Settings → Models with a match pattern and prices.

## Local reports (no Langfuse needed)

The same redacted spans that go to Langfuse are also collected in-process, so every agent run is reported inside the repo too. This works with or without Langfuse keys.

**In the Playwright HTML report.** Each test that calls `agentRun` gets three attachments (`npx playwright show-report`, open the test, then **Attachments**):

| Attachment | Content |
|---|---|
| `agent-report.md` | Totals, context window per model call, tokens by tool and by skill, and a timeline tree. Shown inline, readable as plain text |
| `agent-usage.json` | The same numbers as JSON |
| `agent-spans.jsonl` | Every span: full requests (messages + tool definitions), responses, tool I/O, usage, cost. One JSON object per line |

**On disk.** Under `reports/<OBS_RUN_ID>/` (git-ignored, since it holds prompts):

```
reports/local-20261211-165247/
├─ summary.md                                    all agent runs of this test run, most expensive first
└─ offline-...-opens-the-search-dialog-a721f29b/
   ├─ report.md
   ├─ usage.json
   └─ spans.jsonl
```

`npm run e2e` prints the `summary.md` path at the end; `npm run demo` writes to `reports/local-demo/`. Failed runs (e.g. a provider 429) still get a report showing where they stopped.

- `OBS_RUN_ID` names the run folder and the Langfuse session. `playwright.config.ts` sets it once per run (`GITHUB_RUN_ID` in CI, otherwise a local timestamp), so all workers share it.
- `OBS_REPORT_DIR` changes the folder (default `observability/reports`); `OBS_REPORT_DIR=off` disables the files (attachments stay).
- Query a run without any UI, for example (PowerShell):

  ```powershell
  Get-Content reports\<run>\<test>\spans.jsonl | ConvertFrom-Json | Where-Object type -eq generation | Select-Object name, model, @{n='in';e={$_.usage.input}}, @{n='out';e={$_.usage.output}}
  ```

## Privacy

Prompts, page snapshots, screenshots and tool output can contain secrets and personal data.

- [`src/redact.ts`](src/redact.ts) redacts bearer tokens, API keys, JWTs, `password=`/`token=` values and email addresses, and replaces `data:` media URIs (screenshots) with a placeholder, before anything is attached to a span. The Langfuse processor also applies it as a `mask`. Add patterns via `capture: { extraPatterns: [...] }`.
- `OBSERVABILITY_CAPTURE=metadata-only` (or `capture: { mode: 'metadata-only' }`) drops all content but keeps token counts, segment sizes and timings.
- Redaction is pattern-based and not a guarantee. Decide retention and access in Langfuse before enabling full capture on real data, and never run it against pages you are not authorized to test.
- The model still receives the original, unredacted content; only the trace is redacted.
- Never commit keys; `.env` is git-ignored here.

## Using it in your tests

```ts
import { test, expect } from '<path>/observability/src/playwright-fixture.js';

test('checkout', async ({ agentRun }) => {
  const r = await agentRun({ task, skillPath, llm, model, tools });
  expect(r.usage.totalTokens).toBeLessThan(40_000); // token budget as a regression guard
});
```

The fixture initializes tracing once per worker, attaches `testId`, title, file, project, retry and worker index to the trace, uses `OBS_RUN_ID` as the Langfuse session, adds the trace id to the test annotations, attaches the local report to the test and writes it to `reports/`, and flushes when the test ends. Every process that makes model calls must call `initTracing()` and flush or `shutdown()` before exiting, or the last spans are lost.

## Instrumenting another skill

1. Point `skillPath` at any `SKILL.md` (in code or via `skillPath('<pack>')` from [`examples/skills.ts`](examples/skills.ts)). Name, version and hash are picked up automatically. Put new skill packs under `skills/` (see [`skills/README.md`](skills/README.md)), or set `SKILLS_DIR` to another folder.
2. Pass the tools your agent exposes. For a guide-reading skill, `skillGuideTool(skill)` is enough (see the `core` skill test in `examples/agent.spec.ts`). Anything that calls a model should use `ctx.llm`; mark tools that return skill content with `resultIsSkillContent: true`.
3. Bring a model client: [`createOpenAiClient()`](src/openai-client.ts), or implement the one-method `LlmClient` interface for another provider. Don't also wrap it with a Langfuse provider integration, which would double-count tokens.

If a skill is run by an external coding agent instead of this runtime, use that agent's own telemetry. Hook-based integrations often cannot see the fully assembled context.

## Guide PDF

[`docs/skill-observability-guide.pdf`](docs/skill-observability-guide.pdf) explains the whole setup for a wider audience: architecture, the sequence of events, the 7 instrumentation points with code, how tokens and cost are measured, `agent-usage.json` field by field, and how to adopt it in another Playwright TypeScript project.

The PDF is generated from [`docs/guide.html`](docs/guide.html), so edit the HTML, not the PDF.

**Generate it**

1. Install dependencies once: `npm install` (in `observability/`).
2. Make sure Playwright's Chromium is installed: `npx playwright install chromium`. Skip this if `npm run e2e` already works.
3. Run:

   ```bash
   npm run docs:pdf
   ```

   This runs [`docs/build-pdf.ts`](docs/build-pdf.ts): it opens `docs/guide.html` in headless Chromium, waits for the sequence diagram to render, and prints an A4 PDF with page numbers to `docs/skill-observability-guide.pdf`, overwriting the previous one.

**Updating the content**

- The sample `agent-usage.json`, token counts and costs in the guide are copied from real runs, not generated. After changing the code or the example skill, run `npm run e2e`, copy the new numbers from `reports/<run-id>/…/usage.json` and `report.md` into `guide.html`, then regenerate.
- Line numbers in section 5 ("Where the code is instrumented") refer to `src/`. Check them when those files change.
- To preview without generating a PDF, open `docs/guide.html` in a browser and use print preview (A4).
- After regenerating, scroll through the PDF for near-empty pages. A section that grows by a few lines can push a table or diagram onto its own page, because tables, code blocks and diagrams are never split across pages.

## Layout

| File | Role |
|---|---|
| `src/instrumentation.ts` | Tracer provider, Langfuse span processor, context manager, flush/shutdown |
| `src/agent.ts` | Agent loop, root span, trace-level attributes |
| `src/skill.ts` | `skill.load` span, frontmatter, hash, skill message, guide path guard |
| `src/llm.ts` | Generation span per model call, context segments, usage |
| `src/context.ts` | Splits a request/response into segments; calibrates to provider usage |
| `src/ledger.ts` | Per-run roll-up by kind, skill and tool |
| `src/tools.ts`, `src/playwright-cli-tools.ts` | Tool spans; the `playwright-cli` tools |
| `src/playwright-fixture.ts` | Playwright Test fixture |
| `src/local-report.ts`, `src/playwright-global-teardown.ts` | Local span collector, `report.md` / `usage.json` / `spans.jsonl`, run `summary.md` |
| `src/pricing.ts` | Price table sent to Langfuse; reference prices for the local report |
| `src/redact.ts` | Redaction and capture policy |
| `docs/guide.html`, `docs/build-pdf.ts`, `docs/skill-observability-guide.pdf` | Guide source, PDF build script (`npm run docs:pdf`), generated PDF |
| `skills/` | Verbatim copies of the `playwright-cli` and `core` skill packs (MIT, see `skills/LICENSE`) used by the examples |
| `examples/skills.ts` | Resolves skill paths from `skills/`, or from `SKILLS_DIR` when set |

This folder is self-contained: nothing in it reads files outside `observability/`. To check that after a change, copy the folder somewhere else on its own and run `npm install`, `npm test` and `npm run e2e` there.
