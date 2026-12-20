import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { startActiveObservation } from '@langfuse/tracing';
import { capture, captureError, defaultCapturePolicy } from './redact.js';
import { currentRun } from './run-context.js';
import { estimateTokens } from './tokens.js';
import type { Tool } from './tools.js';
import type { ChatMessage } from './types.js';

const execFileAsync = promisify(execFile);

export interface LoadedSkill {
  name: string;
  description: string;
  /** Absolute path of the SKILL.md. */
  path: string;
  /** Directory holding the skill's guides. */
  dir: string;
  /** Frontmatter version if present, else the short content hash. */
  version: string;
  sha256: string;
  /** Markdown after the frontmatter: what gets injected into the context. */
  body: string;
  bytes: number;
  estimatedTokens: number;
}

/** Minimal frontmatter reader: top-level `key: value` plus one nested `metadata:` block. */
export function parseFrontmatter(source: string): { data: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source);
  if (!match) return { data: {}, body: source };
  const data: Record<string, string> = {};
  let section = '';
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const m = /^(\s*)([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, indent = '', key = '', rawValue = ''] = m;
    const value = rawValue.trim().replace(/^["']|["']$/g, '');
    if (!indent) {
      section = value === '' ? key : '';
      if (value !== '') data[key] = value;
    } else if (section) {
      data[`${section}.${key}`] = value;
    }
  }
  return { data, body: source.slice(match[0].length) };
}

async function gitShortCommit(path: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['log', '-1', '--format=%h', '--', basename(path)], {
      cwd: dirname(path),
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Loads a SKILL.md inside a `skill.load` span. The span records which exact
 * file version went into the context: path, version, sha256, size, tokens.
 */
export async function loadSkill(path: string): Promise<LoadedSkill> {
  const outcome = await startActiveObservation(
    'skill.load',
    async (span) => {
      const policy = currentRun()?.capture ?? defaultCapturePolicy();
      try {
        const absolute = resolve(path);
        const source = await readFile(absolute, 'utf8');
        const { data, body } = parseFrontmatter(source);
        const sha256 = createHash('sha256').update(source).digest('hex');
        const skill: LoadedSkill = {
          name: data.name ?? basename(dirname(absolute)),
          description: data.description ?? '',
          path: absolute,
          dir: dirname(absolute),
          version: data.version ?? data['metadata.version'] ?? sha256.slice(0, 12),
          sha256,
          body,
          bytes: Buffer.byteLength(source),
          estimatedTokens: estimateTokens(body),
        };
        span.update({
          input: capture(policy, { path: absolute }),
          output: { name: skill.name, version: skill.version },
          metadata: {
            skill: skill.name,
            ...(policy.mode === 'full' && { path: capture(policy, absolute) }),
            version: skill.version,
            sha256,
            gitCommit: await gitShortCommit(absolute),
            bytes: skill.bytes,
            estimatedTokens: skill.estimatedTokens,
          },
        });
        return { ok: true as const, skill };
      } catch (error) {
        span.update({
          level: 'ERROR',
          statusMessage: captureError(policy, error instanceof Error ? error.message : String(error)),
        });
        return { ok: false as const, error };
      }
    },
    { asType: 'span' },
  );
  if (!outcome.ok) throw outcome.error;
  return outcome.skill;
}

/** The message that injects a skill into the context, tagged for token attribution. */
export function skillMessage(skill: LoadedSkill): ChatMessage {
  return {
    role: 'system',
    content: `# Skill: ${skill.name} (version ${skill.version})\n\n${skill.body}`,
    origin: { skill: skill.name, label: `skill: ${skill.name}@${skill.version}` },
  };
}

/** Resolves a guide path inside the skill directory; rejects traversal and non-Markdown files. */
export function resolveGuidePath(skill: LoadedSkill, guide: string): string {
  const target = resolve(skill.dir, guide);
  const rel = relative(skill.dir, target);
  if (isAbsolute(guide) || rel.startsWith('..') || rel.split(sep).includes('..') || !target.endsWith('.md')) {
    throw new Error(`Guide must be a .md file inside ${skill.name}: ${guide}`);
  }
  return target;
}

/**
 * Tool that lets the model open one guide from the skill folder (e.g. "locators.md").
 * Its result is skill content, so its tokens are also attributed to the skill.
 */
export function skillGuideTool(skill: LoadedSkill): Tool {
  return {
    resultIsSkillContent: true,
    definition: {
      name: 'read_skill_guide',
      description: `Read a guide from the ${skill.name} skill folder, e.g. "locators.md".`,
      parameters: { type: 'object', properties: { guide: { type: 'string' } }, required: ['guide'] },
    },
    execute: async ({ guide }) => readFile(resolveGuidePath(skill, String(guide)), 'utf8'),
  };
}
