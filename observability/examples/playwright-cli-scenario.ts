import type { ChatMessage } from '../src/types.js';
import { skillPath } from './skills.js';

/** The skill this scenario runs under: skills/playwright-cli/SKILL.md (or SKILLS_DIR). */
export const PLAYWRIGHT_CLI_SKILL_PATH = skillPath('playwright-cli');

export const TASK = 'Open https://playwright.dev and open the search dialog. Report the ref you clicked.';

let id = 0;
const call = (name: string, args: Record<string, unknown>) => ({ id: `call_${++id}`, name, arguments: args });

/**
 * Scripted model replies, in call order. Entry 3 is the nested call made inside
 * `summarize_page_snapshot`; the others are agent-loop turns.
 */
export const SCRIPT: ChatMessage[] = [
  {
    role: 'assistant',
    content: 'I will read the core commands guide and open the site.',
    toolCalls: [
      call('read_skill_guide', { guide: 'core-commands.md' }),
      call('playwright_cli', { args: ['open', 'https://playwright.dev'] }),
    ],
  },
  { role: 'assistant', content: '', toolCalls: [call('summarize_page_snapshot', { focus: 'search button' })] },
  { role: 'assistant', content: 'e7 button "Search (Ctrl+K)"' },
  { role: 'assistant', content: '', toolCalls: [call('playwright_cli', { args: ['click', 'e7'] })] },
  { role: 'assistant', content: 'Opened the search dialog by clicking ref e7 (button "Search (Ctrl+K)").' },
];
