import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Folder holding the skill packs the examples run under. Defaults to the copies in
 * observability/skills/, so the project has no files outside its own folder.
 * SKILLS_DIR overrides it (relative paths resolve from the current directory).
 */
export const SKILLS_DIR = process.env.SKILLS_DIR
  ? isAbsolute(process.env.SKILLS_DIR)
    ? process.env.SKILLS_DIR
    : resolve(process.env.SKILLS_DIR)
  : fileURLToPath(new URL('../skills/', import.meta.url));

/** Path to `<SKILLS_DIR>/<pack>/SKILL.md`. */
export const skillPath = (pack: string) => join(SKILLS_DIR, pack, 'SKILL.md');
