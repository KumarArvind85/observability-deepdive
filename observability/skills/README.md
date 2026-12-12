# Skills used by the observability examples

Verbatim copies of two skill packs from [testdino-hq/playwright-skill](https://github.com/testdino-hq/playwright-skill) at commit `301af1e`, so this folder works on its own:

| Folder | Used by |
|---|---|
| `playwright-cli/` | the demo (`npm run demo`), the offline and live `playwright-cli` specs, and the unit tests |
| `core/` | the live `core` skill spec in `examples/agent.spec.ts` |

They are licensed under the MIT license in [`LICENSE`](LICENSE) (Copyright (c) 2026 TestDino). Keep that file when copying or redistributing them.

## Notes

- **Don't edit these files to change the examples.** The skill's sha256 is its version in traces and reports, and the docs quote numbers measured with these exact bytes.
- Some guides link to skill packs that are not copied here (`../ci/…`, `../pom/…`, `../qa/…`). Those links only matter to a human reader. The agent's `read_skill_guide` tool can only open files inside the loaded skill's own folder.
- To run against skills elsewhere (an updated upstream checkout, or your own), set `SKILLS_DIR` to a folder that contains `playwright-cli/` and `core/`.
- To refresh from upstream, copy the two folders over these, then rerun `npm test` and `npm run e2e`. The skill version and token numbers will change.
