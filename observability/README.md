# Skill observability (Langfuse + TypeScript)

Traces what an agent actually did when it ran under a `SKILL.md` skill:

- **Context-window statistics** on every model call; full request content is opt-in.
- **Tokens** per call, as reported by the provider.
- **Who consumed them**: how many tokens the skill itself costs, and what each tool costs (its schema, the arguments the model wrote, its result, and any model call made *inside* the tool).
- **Which exact skill file** was loaded (version, sha256, git commit; path in full-capture mode).
- **Correlation** to the Playwright test and CI run.

Playwright only executes browser actions. The agent runtime builds the context and calls the model, so that is what is instrumented, at the LLM-client boundary.

## Get the runtime

The Agensi skill contains setup guidance, not the observability runtime. The
runtime packages are not published to npm or PyPI. To obtain the current
experimental implementation, clone the validation branch (Git is required):

```powershell
git clone --branch validation/observability-marketplace-20261220 --single-branch https://github.com/KumarArvind85/observability-deepdive.git
cd observability-deepdive
cd observability
```

If you already have this branch checked out, use its `observability` directory
instead. Review the source and dependency requirements before installing.
For Node.js, build a local tarball and install it in your Playwright project as
described in [Use in another Playwright project](#use-in-another-playwright-project).
For Python, use the same checkout and follow
[Python and pytest-html](#python-and-pytest-html-experimental); install into
the Python environment used by your tests. The validation branch is
experimental and may change; these instructions do not imply universal agent
or MCP coverage.

## Use in another Playwright project

The package supports Node.js 22.15+ and Playwright Test 1.65+. It is an ESM package;
the example consumer uses `"type": "module"`. It runs this project's agent runtime;
it does **not** automatically capture ordinary Playwright tests or external
agents such as Copilot or Claude Code. OpenAI Agents SDK runs can be explicitly
instrumented as described below.

The package has not been published by these instructions. To try it locally, build a
tarball from this folder, then install it in your Playwright project:

```powershell
# In the observability folder
npm install
npm pack

# In the consuming project (replace the path with the actual tarball path)
npm install -D C:\path\to\playwright-skill-observability-0.1.0.tgz @playwright/test typescript @types/node
```

In your Playwright config, initialize the run ID **before workers start** and
optionally register the teardown to generate a combined summary:

```ts
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';
import { initializeObservabilityRun } from 'playwright-skill-observability/playwright-config';

initializeObservabilityRun();
const require = createRequire(join(process.cwd(), 'package.json'));

export default defineConfig({
  reporter: [['list'], ['html', { open: 'never' }]],
  globalTeardown: require.resolve('playwright-skill-observability/playwright-global-teardown'),
});
```

If you already use a global teardown, call this package's default teardown from
your own instead of replacing it. Skip it if you do not need the combined
`summary.md`; individual reports and attachments still work.

Use the fixture in a test and supply your own skill, model client and tools:

```ts
import { join } from 'node:path';
import { createScriptedLlm } from 'playwright-skill-observability';
import { test, expect } from 'playwright-skill-observability/playwright';

test('agent run', async ({ agentRun }) => {
  const result = await agentRun({
    task: 'Explain how you would test a login form.',
    skillPath: join(process.cwd(), 'SKILL.md'),
    llm: createScriptedLlm([{ role: 'assistant', content: 'Test valid and invalid login attempts.' }]),
    model: 'scripted-example',
    tools: [],
  });
  expect(result.stopReason).toBe('completed');
});
```

The complete offline consumer, including its example skill, is in
[`examples/consumer`](examples/consumer). To use it inside this checkout, run
`npm run build` in the observability folder, then run `npm install` and
`npm run typecheck` in `examples/consumer`. Its local dependency points to the
package in this checkout and is installed as a copy. After changing the package,
rebuild it and run `npm ci` in the consumer to refresh that copy. If copying the
example elsewhere, replace the local dependency with the tarball installation
above. Run `npx playwright test` in the consumer
and open the HTML report to see the attachments. This scripted example
does not launch a browser or use a real model. For real runs, use
`createOpenAiClient()` with `OPENAI_API_KEY` or implement `LlmClient`, and supply
your own tools or the exported Playwright CLI tools. The CLI tools require the
Playwright CLI and browser to be installed separately.

The config helper preserves `OBS_RUN_ID` if set, otherwise uses `GITHUB_RUN_ID`
or a generated ID. All workers and teardown then share the same report folder.
Without the helper, workers can generate separate IDs. Set `OBS_REPORT_DIR=off`
to disable files, or change the report root with `OBS_REPORT_DIR`. Langfuse
export is optional and requires `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`.
No `.env` file is loaded automatically in a consuming project. Reports can
contain sensitive prompts and tool output if full capture is enabled; review
[Privacy](#privacy). The fixture installs its own Langfuse provider and restores
the previous provider on shutdown. Existing OpenTelemetry context managers are
preserved, but concurrent tracing setups still require integration testing.

## OpenAI Agents SDK (experimental)

The JavaScript adapter targets `@openai/agents` 0.23.x. Install that SDK
separately, then configure the observer once per Playwright worker **before**
running an agent:

```ts
import { Agent, run, setTraceProcessors } from '@openai/agents';
import { OpenAIAgentsObserver } from 'playwright-skill-observability/openai-agents';
import { test } from 'playwright-skill-observability/playwright';

const observer = new OpenAIAgentsObserver();
setTraceProcessors([observer]); // replaces the SDK's existing processors

test('agent', async ({ observeOpenAIAgents }) => {
  const agent = new Agent({ name: 'browser assistant', instructions: 'Help test the site.' });
  await observeOpenAIAgents(observer, () => run(agent, 'Check the login page.'));
});
```

`setTraceProcessors` replaces all SDK processors, including its default OpenAI
exporter. If you need existing processors, pass them explicitly after the
observer: `setTraceProcessors([observer, ...existingProcessors])`. The observer
must be first because the SDK does not await processor callbacks. Coordinate
this global configuration with other instrumentation and do not replace it
during a run. Tracing must be enabled. Await the entire run and consume any
stream before leaving the fixture. The fixture attaches the existing local
report files and flushes telemetry; configure Langfuse credentials as above.

The adapter records SDK spans, including function calls that the SDK marks as
MCP calls. It does not intercept arbitrary MCP traffic, browser actions,
external processes, or uninstrumented harnesses. Some model providers do not
expose per-call usage. In the JavaScript SDK Responses model, usage and model
metadata may be unavailable when SDK sensitive-data tracing is disabled; the
report marks usage as missing rather than zero. The SDK's sensitive-data and
other exporter settings are independent of this package's capture policy.
Enabling SDK sensitive-data tracing can expose prompts and responses to other
SDK processors even when this package is metadata-only.

To report MCP `isError` results, wrap the SDK server's custom-data extractor
before constructing the agent:

```ts
// `server` is an existing MCPServerStdio, MCPServerStreamableHttp or MCPServerSSE.
server.customDataExtractor = observer.mcpErrorExtractor(server.customDataExtractor);
```

The wrapper preserves an existing extractor and its returned custom data.
It requires the SDK server to expose `callToolResult`; without this setup the
SDK's default path can discard the error flag. The tool result still reaches
the agent, and error details are not copied into the observation.

## LangChain and LangGraph for Node.js (experimental)

Install `@langchain/core` `^1.5.6` alongside the local runtime package. For
LangGraph, install a compatible `@langchain/langgraph` separately (the tests
use `^1.8.1`). Pass the
provided handler in the runnable's callback configuration, without replacing
any callbacks your project already needs:

```ts
import { LangChainObserver } from 'playwright-skill-observability/langchain';
import { test } from 'playwright-skill-observability/playwright';

const observer = new LangChainObserver();

test('agent', async ({ observeLangChain }) => {
  // `graph` is your existing compiled LangGraph graph or LangChain runnable.
  await observeLangChain(observer, (handler) =>
    graph.invoke('Check the page', { callbacks: [handler] }),
  );
});
```

Add the handler to any existing callback list rather than discarding it. Await
the whole invocation, including consuming streams inside the callback. Each
run gets `langchain-report.md`, `langchain-usage.json`, and
`langchain-spans.jsonl` Playwright attachments. With Langfuse configured, the
same observations are exported there. Chain, model, tool and retriever callback
events are captured when propagated to the handler; model usage is reported
only when the provider exposes a supported usage field. Metadata-only capture
is the default; names and identifiers may still contain sensitive information.

This does not intercept external processes, arbitrary MCP requests, or
uninstrumented clients. A tool-returned error represented as ordinary data,
including an MCP error result, is not necessarily a callback error. The
offline tests exercise actual LangGraph, LangChain callbacks and scripted
models, including streaming and parallel runs. A synthetic LangGraph run was
also verified in the Langfuse Cloud API and UI; live-provider validation for
this adapter remains outstanding.

## Python and pytest-html (experimental)

The Python package in [`python`](python) targets Python 3.10+ and
`openai-agents` 0.27.x. From the repository, install it into the same environment
as your pytest Playwright project with `pip install .\python`. It registers a
pytest plugin and requires `pytest-html`. For example:

```python
from agents import Agent, Runner

async def test_agent(observe_openai_agents):
    with observe_openai_agents():
        result = await Runner.run(Agent(name="assistant"), "Check the page")
    assert result.final_output
```

Use the async pytest support already configured in your project and run
`pytest --html=report.html --self-contained-html`. Each observed run adds a JSON
attachment containing span timing, nesting, failures, available model usage
and MCP markers. The Python adapter records metadata only; model and tool
content are not captured. It creates Langfuse observations only when both
`LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` are set. The Python SDK's
default exporter is independent and may send traces to OpenAI: configure it
according to your privacy requirements before running. SDK names and other
metadata can themselves be sensitive. This integration is not a universal
MCP or agent-harness interceptor.

For Python MCP error reporting, configure the pytest plugin's
`observe_mcp_errors` fixture when creating the server:

```python
async def test_mcp_agent(observe_openai_agents, observe_mcp_errors):
    server = MCPServerStdio(
        params={"command": "your-mcp-server", "args": []},
        custom_data_extractor=observe_mcp_errors(),
    )
    async with server:
        agent = Agent(name="assistant", mcp_servers=[server])
        with observe_openai_agents():
            await Runner.run(agent, "Check the page")
```

Import `MCPServerStdio` from `agents.mcp`. To preserve an existing extractor,
pass it to `observe_mcp_errors(existing_extractor)`. An MCP error becomes an
error in the local report and Langfuse without including its details.

Both adapters are experimental: real MCP server, live provider, Langfuse UI,
parallel-worker and marketplace release validation remain necessary before
production or marketplace publication.

**Validation update:** the preceding note predates the offline tests described
in [Release validation](#release-validation). Those tests now exercise a real
local MCP server and actual SDK runners in both languages with a scripted
model. They do not replace live provider, Langfuse UI or full release checks.

**Live validation update:** synthetic Node and Python agent/MCP traces,
including configured MCP error markers, were verified in the Langfuse Cloud v4
UI and API. The model was scripted, so this is not live-provider validation.

## Consumer checklist and troubleshooting

This section supplements the examples above and takes precedence over the
repository-specific walkthroughs below when using the SDK adapters.

### Choose the integration

| Your project | Use | What is observed |
|---|---|---|
| Node Playwright project using this package's agent runtime | `agentRun` fixture | Runs created with `agentRun`, including their instrumented model and tool calls |
| Node Playwright project using OpenAI Agents SDK | `observeOpenAIAgents` fixture and `OpenAIAgentsObserver` | SDK spans inside the explicitly observed run |
| Node Playwright project using LangChain or LangGraph | `observeLangChain` fixture and `LangChainObserver` | Propagated chain, model, tool and retriever callbacks inside the observed run |
| Python pytest project using OpenAI Agents SDK | `observe_openai_agents` fixture | SDK spans inside the context manager; pytest-html gets a JSON attachment |
| Other agents, harnesses, direct MCP clients or ordinary Playwright tests | Not automatically supported | No coverage unless separately instrumented by a supported integration |

The Node adapter requires `@openai/agents` `^0.23.2` as a separate optional
peer dependency; the Python package requires `openai-agents>=0.27,<0.28`.
These are different SDKs and version ranges. MCP coverage is limited to
function spans marked by the SDK, not all MCP requests or other processes.
These adapters have not yet been validated against a real MCP server, live
provider or Langfuse UI. Do not treat them as production-ready.

**Validation update:** local MCP server and SDK runner coverage has since been
added; live provider and Langfuse UI verification remain outstanding.

### First run: Node consumer

1. Install the local npm tarball and configure Playwright as shown in
   [Use in another Playwright project](#use-in-another-playwright-project).
   Put a real `SKILL.md` in your project and use the `agentRun` example there,
   or run the supplied [`examples/consumer`](examples/consumer) example.
2. With no Langfuse keys configured, run `npx playwright test`, then
   `npx playwright show-report`. Open the test and its **Attachments**:
   `agent-report.md`, `agent-usage.json`, and `agent-spans.jsonl`.
   The scripted example does not call a live model or launch a browser.
3. If you need the OpenAI Agents SDK adapter, also install
   `npm install -D @openai/agents@^0.23.2` and follow
   [OpenAI Agents SDK](#openai-agents-sdk-experimental). The first observed
   run uses `openai-agent-report.md`, `openai-agent-usage.json`, and
   `openai-agent-spans.jsonl`; subsequent runs of that fixture in the same
   test use numbered names such as `openai-agent-2-report.md`. The shown
   `Agent` example calls a real model: supply your provider credentials and
   budget before running it. It does not configure browser or MCP tools.
4. The report files default to `reports/<OBS_RUN_ID>/` relative to the test
   process's working directory. `OBS_REPORT_DIR=off` disables those files,
   not Playwright attachments. Configure the optional global teardown to
   generate the combined `summary.md`. Each fixture numbers its own runs;
   preserve both the HTML report and any separately written files in CI.

The detailed context-window and per-skill/tool attribution sections in the
walkthrough below describe **this package's agent runtime**. The SDK adapter
does not reconstruct those details; model, usage and cached-token information
may be missing. A partial total covers only calls with reported usage, and an
unavailable value is not a measured zero.

### First run: Python consumer

Install the local Python package in the Python environment used to run pytest,
then verify the fixture and report without a model, browser or network exporter.
These PowerShell commands assume this repository is available locally:

```powershell
# From the observability directory
python -m pip install .\python
$env:LANGFUSE_PUBLIC_KEY = ""
$env:LANGFUSE_SECRET_KEY = ""
```

In the consuming project's `test_observability_smoke.py`, use this isolated
smoke test:

```python
from agents import generation_span, set_trace_processors, set_tracing_disabled

# Smoke test only: this replaces the SDK's existing processors.
set_trace_processors([])
set_tracing_disabled(False)


def test_observability_smoke(observe_openai_agents):
    with observe_openai_agents():
        with generation_span(model="offline-example",
                             usage={"input_tokens": 12, "output_tokens": 3}):
            pass
```

Run `python -m pytest test_observability_smoke.py --html=report.html
--self-contained-html` from the directory containing the test. Open
`report.html`, expand the test, and inspect its **Agent observability** extra:
the JSON should report one model call, 12 input tokens and 3 output tokens.
This synthesizes an SDK span; it is not a real agent, model, MCP or Langfuse
test. Do not copy `set_trace_processors([])` into an existing suite without
understanding that it removes that suite's SDK exporters.

For a real async agent, install and configure an async pytest plugin such as
`pytest-asyncio` in your project, add `import pytest` and
`@pytest.mark.asyncio` to the earlier `async def test_agent` example, and
provide the model provider's credentials. The
package does not install a browser or provide an agent's browser/MCP tools.
Run within `observe_openai_agents()`, await all work and consume streams before
exiting. The package registers its pytest fixture automatically when installed;
the Python SDK's other tracing processors and their privacy settings remain
independent.

### Optional Langfuse setup and privacy

1. Set **both** `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` in the test
   process's environment or CI secret store; configure `LANGFUSE_BASE_URL` for
   your Langfuse deployment as needed. Do not put keys in test files or reports.
   The Python fixture rejects a partial key pair; Node only enables export when
   both are present. Without a pair, local reporting is still available.
2. After a run, inspect the relevant trace in the configured Langfuse project.
   Node `agentRun` adds a `langfuse-trace` annotation on successful runs;
   the Node SDK adapter's attachment includes the trace ID. Python's report
   does not expose a Langfuse trace ID. Live UI behavior remains unverified.
3. Metadata-only is the default for Node; Python currently records metadata
   only. Names, test identifiers, timestamps and usage can still be sensitive.
   The older Langfuse walkthrough below describes content visible **only with
   full capture** where applicable: prompts, replies, tool inputs and outputs,
   skill paths and provider error details are not shown by default.
   Full capture in Node is an opt-in and pattern-based redaction is not a
   guarantee. Other SDK exporters and the model provider have separate privacy
   settings and may receive data independently.

### Common problems

| Symptom | Check |
|---|---|
| No Node attachments | Import `test` from `playwright-skill-observability/playwright`, call the appropriate fixture inside that test, enable the HTML reporter, and open the correct test attempt. |
| Node SDK observer reports it is not registered | Enable SDK tracing and register the observer **first** before starting the run. `setTraceProcessors` replaces existing processors; preserve any required processors explicitly. |
| Python fixture not found | Install the local Python package into the interpreter running `python -m pytest` and ensure pytest plugin autoloading has not been disabled. |
| Python reports tracing is disabled or spans are unfinished | Enable SDK tracing, await the agent and any stream inside the context, and do not replace processors after the fixture registers. |
| Missing tokens, model, costs or context details | The SDK/provider may not expose them; use the incomplete/missing indicators rather than assuming zero. SDK reports do not provide the built-in runtime's per-skill attribution. |
| No Langfuse trace | Check both keys, deployment URL, network access, and exporter logs; ensure the run completed and had time to flush. Local attachments alone do not prove export succeeded. |
| Unexpected remote trace data | Review OpenAI SDK and other exporter settings separately; this package's metadata-only policy does not control them. |

For Python with Langfuse Cloud or self-hosted v4, setting
`OBS_LANGFUSE_INGESTION_VERSION=4` opts into its v4 OTLP ingestion header.
This option has been verified with Python `langfuse` 3.15; use a version
supporting its `additional_headers` constructor argument. Leave it unset for
older Langfuse installations. Invalid values fail the pytest fixture.

## Release validation

The workflow in
[`../.github/workflows/observability-validation.yml`](../.github/workflows/observability-validation.yml)
defines Windows/Linux, Node and Python checks, clean package-install smoke
tests, and skill validation. A configured matrix is not evidence that every
combination has passed: inspect the CI results for the release commit.

To run the offline MCP checks locally from `observability` (PowerShell):

```powershell
# Install the Python package into the interpreter used for the tests.
python -m pip install .\python
$env:OBS_TEST_PYTHON = (Get-Command python).Source
$env:LANGFUSE_PUBLIC_KEY = ""
$env:LANGFUSE_SECRET_KEY = ""
$env:OBS_REPORT_DIR = "off"
npx tsx --test test\integration\openai-mcp.test.ts
npx playwright install chromium
npx playwright test --config test\integration\playwright.config.ts
python -m pytest python\tests -q --html=pytest-report.html --self-contained-html
python python\tests\check_html_report.py pytest-report.html
```

These tests launch a real local MCP server and actual OpenAI Agents SDK runners.
The model is deliberately scripted, and model-generation spans are supplied by
that test model, so this does not verify a live model's usage or streaming.
The Node Playwright test checks its MCP report attachment and privacy; the
Python checker inspects the pytest-html attachment. The test server requires
the MCP SDK installed through the Python package's dependencies.

The Node checks also exercise a streamed SDK run and concurrent MCP calls with
a scripted model. A separate built-in-agent test clicks a synthetic page in
real Chromium and checks its Playwright report attachment. These checks do not
establish support for other agent harnesses or a live provider stream.

Known limitation: in the Node SDK's default MCP path, the tested server's
`isError` tool result reaches the model but is not exposed as an error on the
SDK function span, so this adapter does not mark that observation as failed.
Do not rely on the report to identify every MCP tool failure.

**MCP error-reporting update:** the limitation above describes an unconfigured
server. Use the opt-in Node or Python MCP extractor described above to report
the SDK's `isError` flag. This covers server-reported tool results on supported
SDK paths, not arbitrary MCP clients or uninstrumented harnesses.

For an explicitly approved live Langfuse check, configure a dedicated test
project's keys and `LANGFUSE_BASE_URL` in the process environment or `.env`.
The following sends a synthetic local MCP run to that project and verifies
usage, nesting, session correlation and metadata-only capture through the
Langfuse v2 observations API (Langfuse Cloud or self-hosted v4):

```powershell
$env:OBS_LIVE_VALIDATION = "1"
$env:OBSERVABILITY_CAPTURE = "metadata-only"
$env:OBS_LIVE_MODEL = "0"
$env:OBS_TEST_PYTHON = (Get-Command python).Source
node --use-system-ca --env-file=.env --import tsx test\integration\live-validation.ts
```

For an approved synthetic MCP failure check, set `OBS_LIVE_MCP_ERROR=1`
before the Node command above or the Python command below. Reset it to `0`
for a successful tool call.

For the Python plugin, install `truststore` in the test environment and set
the Langfuse credentials and URL as process environment variables. With
separate approval to send synthetic data to a v4 test project, run:

```powershell
$env:OBS_LIVE_VALIDATION = "1"
$env:OBS_LANGFUSE_INGESTION_VERSION = "4"
$env:OBS_LIVE_REPORT_PATH = "python-live-report.html"
python python\tests\live_validation.py
```

The Python check uses the system trust store and verifies observations through
the Langfuse API; it does not make a live model call.

For a separately approved, potentially billable real model call, provide
`OPENAI_API_KEY` and set `OBS_LIVE_MODEL=1`. This uses `gpt-4.1-mini`, one
agent turn and a maximum of 32 output tokens; it does not exercise MCP in that
mode. A 429, authentication failure, or unavailable API is a failed live
check, not a pass. These synthetic tests replace the OpenAI SDK's tracing
processor list, request sensitive SDK data to test usage, and apply this
package's metadata-only capture; do not use that SDK setting on real data
without independently reviewing every exporter.

Before creating a skill ZIP, validate
`marketplace/playwright-agent-observability` with the Agent Skills
`skills-ref` validator. The workflow pins the reference validator revision.
Then run `python marketplace\build_skill.py <output-zip>` from this directory.
The ZIP contains only the skill and MIT license; inspect and test it in an
authorized marketplace client before submission. The runtime packages are
separate distributions and are not included in the ZIP.

Release remains blocked until the CI matrix and clean installations pass for
the release commit, an authorized live model and Langfuse project are tested,
and the marketplace's current upload and listing requirements are verified.
Use synthetic data and a dedicated project for live checks, compare the reports
against the Langfuse trace, and review the SDK's independent exporters. Do not
enable live tests or publish merely because the offline tests pass.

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
5. Click **`agent-spans.jsonl`** to download every span: metadata, usage, cost and duration. Requests, responses and tool I/O are included only when full capture is enabled.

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
   - **Input**: a content-free summary by default; the request is captured only when full capture is enabled.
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
| Complete context window (full capture only) | – (download `agent-spans.jsonl`) | – | `input` of `generation` spans | `llm.call` → Input |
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
├─ llm.call #1  (generation)           input: metadata by default; full messages only if enabled · usageDetails · contextWindow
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
- When a provider omits usage, the call is marked unreported and unpriced; run totals cover only calls with reported usage and are labeled incomplete.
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
| `agent-spans.jsonl` | Every span: metadata, usage and cost; requests, responses and tool I/O only in full-capture mode. One JSON object per line |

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
- Metadata-only capture is the default: prompt, response, tool argument and error content is omitted while token counts, segment sizes and timings remain. Explicitly enable full capture with `OBSERVABILITY_CAPTURE=full` or `capture: { mode: 'full' }`.
- Metadata such as test titles, skill names, tool names, and model names is still recorded and can itself contain sensitive information. Avoid putting secrets in those identifiers.
- Redaction is pattern-based and not a guarantee. Decide retention and access in Langfuse before enabling full capture on real data, and never run it against pages you are not authorized to test.
- The model still receives the original, unredacted content; only the trace is redacted.
- Never commit keys; `.env` is git-ignored here.

## Using it in your tests

```ts
import { test, expect } from 'playwright-skill-observability/playwright';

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
