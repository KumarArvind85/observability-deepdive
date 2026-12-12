import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { skillGuideTool, type LoadedSkill } from './skill.js';
import type { Tool } from './tools.js';

const execFileAsync = promisify(execFile);

export interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
export type CliExecutor = (args: string[]) => Promise<CliResult>;

/** Commands documented in playwright-cli/SKILL.md. */
const ALLOWED_COMMANDS = new Set([
  'open', 'goto', 'snapshot', 'click', 'dblclick', 'fill', 'type', 'select', 'check', 'uncheck', 'hover',
  'drag', 'upload', 'close', 'go-back', 'go-forward', 'reload', 'press', 'keydown', 'keyup', 'mousemove',
  'mousedown', 'mouseup', 'mousewheel', 'dialog-accept', 'dialog-dismiss', 'tab-list', 'tab-new',
  'tab-select', 'tab-close', 'screenshot', 'pdf', 'resize', 'console', 'requests', 'find', 'tracing-start',
  'tracing-stop', 'state-save', 'state-load', 'cookie-list', 'localstorage-list', 'sessionstorage-list',
  'list', 'close-all',
]);

/** The skill itself says to prefer built-in commands over arbitrary code. */
const NEEDS_OPT_IN = new Set(['eval', 'run-code']);

/**
 * Windows installs `playwright-cli` as a .cmd shim, which Node refuses to spawn without a shell
 * (and we never use one). Resolve the shim to `node <entry.js>` instead.
 */
export function resolveCliCommand(
  bin = process.env.PLAYWRIGHT_CLI_BIN ?? 'playwright-cli',
  pathEnv = process.env.PATH ?? '',
): { file: string; prefix: string[] } {
  if (process.platform !== 'win32' || /\.js$/i.test(bin)) {
    return /\.js$/i.test(bin) ? { file: process.execPath, prefix: [bin] } : { file: bin, prefix: [] };
  }
  const shim = isAbsolute(bin) ? [bin] : pathEnv.split(delimiter).map((dir) => join(dir, `${bin}.cmd`));
  for (const candidate of shim) {
    const entry = join(dirname(candidate), 'node_modules', '@playwright', 'cli', 'playwright-cli.js');
    if (existsSync(candidate) && existsSync(entry)) return { file: process.execPath, prefix: [entry] };
  }
  return { file: bin, prefix: [] };
}

/** Spawns the CLI without a shell, so model-supplied arguments are never interpreted by one. */
export function createCliExecutor(bin?: string): CliExecutor {
  const { file, prefix } = resolveCliCommand(bin);
  return async (args) => {
    try {
      const { stdout, stderr } = await execFileAsync(file, [...prefix, ...args], {
        timeout: 60_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string; code?: number | string; message: string };
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? e.message, exitCode: typeof e.code === 'number' ? e.code : 1 };
    }
  };
}

const SNAPSHOT = `- banner [ref=e1]:
  - link "Playwright" [ref=e2]
  - navigation [ref=e3]:
    - link "Docs" [ref=e4]
    - link "API" [ref=e5]
    - link "Community" [ref=e6]
  - button "Search (Ctrl+K)" [ref=e7]
- main [ref=e8]:
  - heading "Playwright enables reliable end-to-end testing for modern web apps." [level=1] [ref=e9]
  - link "Get started" [ref=e10]
  - list [ref=e11]:
    - listitem [ref=e12]: Auto-wait
    - listitem [ref=e13]: Web-first assertions
    - listitem [ref=e14]: Tracing
- contentinfo [ref=e15]:
  - link "GitHub" [ref=e16]
  - link "Discord" [ref=e17]`;

/** Deterministic stand-in so the demo and tests run without a browser. */
export function createDryRunExecutor(): CliExecutor {
  return async (args) => {
    const command = args.find((a) => !a.startsWith('-')) ?? '';
    const stdout =
      command === 'snapshot'
        ? SNAPSHOT
        : command === 'open' || command === 'goto'
          ? `### Page\n- URL: ${args.find((a) => /^https?:/.test(a)) ?? 'about:blank'}\n- Title: Playwright\n### Snapshot\n${SNAPSHOT}`
          : `### Result\nOK: ${args.join(' ')}`;
    return { stdout, stderr: '', exitCode: 0 };
  };
}

export interface PlaywrightCliToolOptions {
  skill: LoadedSkill;
  exec: CliExecutor;
  /** Permit `eval` / `run-code`. Off by default, per the skill's security guidance. */
  allowRunCode?: boolean;
}

export function playwrightCliTools({ skill, exec, allowRunCode = false }: PlaywrightCliToolOptions): Tool[] {
  const runCli = async (args: unknown): Promise<CliResult> => {
    if (!Array.isArray(args) || args.length === 0 || !args.every((a) => typeof a === 'string')) {
      throw new Error('`args` must be a non-empty array of strings, e.g. ["click", "e15"]');
    }
    const command = args.find((a: string) => !a.startsWith('-'));
    if (!command) throw new Error('No playwright-cli command found in args');
    if (NEEDS_OPT_IN.has(command) && !allowRunCode) {
      throw new Error(`\`${command}\` is disabled; use a built-in command instead`);
    }
    if (!ALLOWED_COMMANDS.has(command) && !NEEDS_OPT_IN.has(command)) {
      throw new Error(`Unsupported playwright-cli command: ${command}`);
    }
    return exec(args as string[]);
  };

  return [
    {
      definition: {
        name: 'playwright_cli',
        description: 'Run one playwright-cli command. Pass the arguments after "playwright-cli", e.g. ["click","e15"].',
        parameters: {
          type: 'object',
          properties: { args: { type: 'array', items: { type: 'string' } } },
          required: ['args'],
        },
      },
      async execute({ args }) {
        const result = await runCli(args);
        return result.exitCode === 0
          ? result.stdout
          : `exit code ${result.exitCode}\n${result.stderr}\n${result.stdout}`.trim();
      },
    },
    skillGuideTool(skill),
    {
      definition: {
        name: 'summarize_page_snapshot',
        description:
          'Take a page snapshot and have a small model extract only the elements/refs relevant to `focus`. ' +
          'Use instead of a raw snapshot when the page is large.',
        parameters: { type: 'object', properties: { focus: { type: 'string' } }, required: ['focus'] },
      },
      async execute({ focus }, ctx) {
        const snapshot = await runCli(['snapshot']);
        // This model call happens inside the tool, so it is a child generation of the tool span.
        const response = await ctx.llm.complete({
          model: ctx.nestedModel,
          messages: [
            {
              role: 'system',
              content: 'Extract only the page elements relevant to the focus. Reply with one line per element: ref, role, name.',
            },
            { role: 'user', content: `Focus: ${String(focus)}\n\nSnapshot:\n${snapshot.stdout}` },
          ],
        });
        return response.message.content;
      },
    },
  ];
}
