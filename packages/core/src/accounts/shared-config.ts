import { lstatSync, mkdirSync, readlinkSync, statSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AccountEngine } from './account-homes';

export interface LinkReport {
  linked: string[];
  kept: string[];
}

interface Entry {
  name: string;
  source: string;
  target: string;
}

const CLAUDE_ENTRIES = ['settings.json', 'CLAUDE.md', 'skills', 'plugins', 'agents', 'commands', 'output-styles', 'hooks', 'keybindings.json'];
const CODEX_ENTRIES = ['config.toml', 'AGENTS.md', 'prompts', 'skills'];

function entriesOf(engine: AccountEngine, accountDir: string, userHome: string): Entry[] {
  if (engine === 'opencode') {
    return [{ name: join('config', 'opencode'), source: join(userHome, '.config', 'opencode'), target: join(accountDir, 'config', 'opencode') }];
  }
  const [dir, names] = engine === 'claude' ? ['.claude', CLAUDE_ENTRIES] : ['.codex', CODEX_ENTRIES];
  return names.map((name) => ({ name, source: join(userHome, dir, name), target: join(accountDir, name) }));
}

/** Gives an account home the owner's CLI settings, skills and commands as symlinks; logins, histories and caches stay separate. */
export function linkSharedConfig(engine: AccountEngine, accountDir: string, userHome: string = homedir()): LinkReport {
  const report: LinkReport = { linked: [], kept: [] };
  for (const { name, source, target } of entriesOf(engine, accountDir, userHome)) {
    if (statSync(source, { throwIfNoEntry: false }) === undefined) continue;
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing === undefined) {
      mkdirSync(dirname(target), { recursive: true });
      symlinkSync(source, target);
      report.linked.push(name);
    } else if (!existing.isSymbolicLink() || resolve(dirname(target), readlinkSync(target)) !== source) {
      report.kept.push(name);
    }
  }
  return report;
}
