# observability-deepdive

Observability for AI agents that run Playwright skills (`SKILL.md`), built with TypeScript, OpenTelemetry and [Langfuse](https://langfuse.com).

For every agent run inside a Playwright test it records:

- **The complete context window** sent on each model call: system prompt, injected skill, tool definitions, history and tool results.
- **Tokens** per call, as reported by the provider, plus how they split across the skill and each tool (including model calls made inside a tool).
- **Cost** per call and per run.
- **Which exact skill file** was loaded (version and sha256), and which test, retry and CI run produced the trace.

You can view the results in three places: the **Playwright HTML report** (`agent-report.md`, `agent-usage.json` and `agent-spans.jsonl` attachments on each test), **local files** under `observability/reports/`, and **Langfuse** (optional).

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

To export traces to Langfuse or run against a real OpenAI model, copy `observability/.env.example` to `observability/.env` and fill in the keys. `.env` is git-ignored.

## Documentation

| | |
|---|---|
| [observability/README.md](observability/README.md) | Full documentation: workflow, walkthrough, measurement, cost, local reports, privacy, adopting it in other projects |
| [observability/docs/skill-observability-guide.pdf](observability/docs/skill-observability-guide.pdf) | Detailed guide for presenting the approach (regenerate with `npm run docs:pdf`) |
| [observability/skills/README.md](observability/skills/README.md) | The skill packs used by the examples and where they come from |

## Origin and license

This project started as a fork of [testdino-hq/playwright-skill](https://github.com/testdino-hq/playwright-skill), whose history is kept in this repository. Only the `observability/` folder remains. It includes verbatim copies of the upstream `playwright-cli` and `core` skill packs, which stay under the upstream MIT license in [observability/skills/LICENSE](observability/skills/LICENSE).

Everything else is licensed under the MIT license in [LICENSE](LICENSE).
