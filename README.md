# observability-deepdive

Observability for AI agents that run Playwright skills (`SKILL.md`), built with TypeScript, OpenTelemetry and [Langfuse](https://langfuse.com).

For every agent run inside a Playwright test it records:

- **Context-window statistics** per model call; optionally capture the full request, including system prompt, skill, tool definitions and history.
- **Tokens** per call, as reported by the provider, plus how they split across the skill and each tool (including model calls made inside a tool).
- **Cost** per call and per run.
- **Latency** of every model call, tool call and the whole run.
- **Which exact skill file** was loaded (version and sha256), and which test, retry and CI run produced the trace.

You can view the results in three places: the **Playwright HTML report** (`agent-report.md`, `agent-usage.json` and `agent-spans.jsonl` attachments on each test), **local files** under `observability/reports/`, and **Langfuse** (optional).

Other Playwright Test projects can install the built package and use its agent
fixture; see [Use in another Playwright project](observability/README.md#use-in-another-playwright-project).
It traces this project's agent runtime, not arbitrary external coding agents or
ordinary Playwright tests automatically.

## Quick start

Requires Node.js 22.15 or later (the scripts use `--use-system-ca`).

```bash
cd observability
npm install
npx playwright install chromium   # once, for the HTML report and PDF build
npm test                          # unit tests, no network
npm run e2e                       # Playwright specs (offline scripted model)
npx playwright show-report        # open a test, then Attachments
```

To export traces to Langfuse or run against a real OpenAI model, copy `observability/.env.example` to `observability/.env` and fill in the keys. `.env` is git-ignored. Then use `$env:OBS_LIVE="1"; npm run e2e` (PowerShell) or `OBS_LIVE=1 npm run e2e` (bash) to include the live specs, which need OpenAI API credit.

## Viewing tokens, cost and latency

After `npm run e2e`:

1. **Playwright HTML report:** run `npx playwright show-report`, click a test, and expand **Attachments → `agent-report.md`**. It shows:
   - **Totals:** tokens and cost.
   - **Context window per model call:** input/output tokens, cost, latency in ms, and how the input splits across system prompt, skill, tool definitions, history and tool results.
   - **Tokens by tool and by skill.**
   - **Timeline:** the duration of every step.

   `agent-usage.json` has the same numbers as JSON. `agent-spans.jsonl` includes request and response content only when full capture is enabled.
2. **Local files:** `observability/reports/<run-id>/summary.md` lists all agent runs of the test run, most expensive first. The console prints its path at the end of `npm run e2e`.
3. **Langfuse:** go to **Tracing** (or **Sessions** → run id) and open a trace. Click an `llm.call` to see tokens, cost and latency; full request content requires opt-in. The **Timeline** view shows latency as a waterfall.

The step-by-step guide, including a table of where each metric appears, is in [observability/README.md → Generate and view the results](observability/README.md#generate-and-view-the-results-step-by-step).

## Documentation

| | |
|---|---|
| [observability/README.md](observability/README.md) | Full documentation: workflow, walkthrough, measurement, cost, local reports, privacy, adopting it in other projects |
| [observability/docs/skill-observability-guide.pdf](observability/docs/skill-observability-guide.pdf) | Detailed guide for presenting the approach (regenerate with `npm run docs:pdf`) |
| [observability/skills/README.md](observability/skills/README.md) | The skill packs used by the examples and where they come from |

## Origin and license

This project started as a fork of [testdino-hq/playwright-skill](https://github.com/testdino-hq/playwright-skill), whose history is kept in this repository. Only the `observability/` folder remains. It includes verbatim copies of the upstream `playwright-cli` and `core` skill packs, which stay under the upstream MIT license in [observability/skills/LICENSE](observability/skills/LICENSE).

Everything else is licensed under the MIT license in [LICENSE](LICENSE).
