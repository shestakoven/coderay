import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { CardRecord, EngineId } from '@ide/protocol';
import { SYSTEM_HOME, type AccountHome } from '../accounts/account-homes';
import type { AccountStore } from '../accounts/account-store';
import { codexEnv, codexUnder, type CodexCommand } from '../agent/codex/command';
import { opencodeEnv, opencodeUnder, type OpencodeCommand } from '../agent/opencode/command';
import { createRun } from '../git/git-run';
import { isRecord, parseJson } from '../json';
import type { CardCommands } from './card-launch';

export type FindSessionId = (card: CardRecord, startedAt: number) => Promise<string | null>;

export interface SessionSearch {
  root: string;
  commands: CardCommands;
  accounts: Partial<Record<EngineId, AccountStore>>;
  /** The session ids the board's cards already hold. */
  held: () => ReadonlySet<string>;
}

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 5_000;
const LIST_TIMEOUT_MS = 10_000;
// The first prompt can come before the CLI has written its session down.
const ATTEMPTS = 5;
const RETRY_MS = 2_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ROLLOUT = /^rollout-[\dT-]+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

export async function gitBranch(cwd: string): Promise<string | null> {
  try {
    const branch = (await createRun(cwd)(['rev-parse', '--abbrev-ref', 'HEAD'], { readOnly: true, timeoutMs: GIT_TIMEOUT_MS })).trim();
    return branch === '' || branch === 'HEAD' ? null : branch;
  } catch {
    return null;
  }
}

// codex names its day folders by local time, or UTC where it cannot tell the offset: a day either side covers both.
function dayDirs(startedAt: number): string[] {
  const dirs: string[] = [];
  const day = new Date(startedAt - DAY_MS);
  day.setHours(0, 0, 0, 0);
  for (; day.getTime() <= Date.now() + DAY_MS; day.setDate(day.getDate() + 1)) {
    dirs.push(join(String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')));
  }
  return dirs;
}

async function codexSession(command: CodexCommand, home: AccountHome, startedAt: number, held: ReadonlySet<string>): Promise<string | null> {
  const sessions = join(codexEnv(codexUnder(command, home)).CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
  let newest: { id: string; born: number } | null = null;
  for (const day of dayDirs(startedAt)) {
    const dir = join(sessions, day);
    for (const name of await readdir(dir).catch(() => [])) {
      const id = ROLLOUT.exec(name)?.[1];
      if (id === undefined || held.has(id)) continue;
      const born = (await stat(join(dir, name))).birthtimeMs;
      if (born >= startedAt && (newest === null || born > newest.born)) newest = { id, born };
    }
  }
  return newest?.id ?? null;
}

async function opencodeSession(
  command: OpencodeCommand, home: AccountHome, root: string, startedAt: number, held: ReadonlySet<string>,
): Promise<string | null> {
  // opencode's --port answers with every session of the home, not this process's, and has none before the first prompt: it cannot pin the id.
  const base = opencodeUnder(command, home);
  const { stdout } = await run(base.command, [...base.args, 'session', 'list', '--format', 'json', '-n', '5'], {
    cwd: root, env: opencodeEnv(base), timeout: LIST_TIMEOUT_MS,
  });
  const sessions = parseJson(stdout);
  let newest: { id: string; created: number } | null = null;
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!isRecord(session) || typeof session.id !== 'string' || typeof session.created !== 'number' || held.has(session.id)) continue;
    if (session.created >= startedAt && (newest === null || session.created > newest.created)) newest = { id: session.id, created: session.created };
  }
  return newest?.id ?? null;
}

function lookup(search: SessionSearch, card: CardRecord, startedAt: number): (() => Promise<string | null>) | null {
  const { codex, opencode } = search.commands;
  const store = card.engine === 'shell' ? undefined : search.accounts[card.engine];
  const home = card.accountId === null ? SYSTEM_HOME : store?.home(card.accountId);
  if (home === undefined) return null;
  if (card.engine === 'codex' && codex !== undefined) return () => codexSession(codex, home, startedAt, search.held());
  if (card.engine === 'opencode' && opencode !== undefined) return () => opencodeSession(opencode, home, search.root, startedAt, search.held());
  return null;
}

/** The session a codex or opencode card started: the newest one created since its process started that no card holds; null when none is found. */
export function sessionIdFinder(search: SessionSearch): FindSessionId {
  return async (card, startedAt) => {
    const look = lookup(search, card, startedAt);
    if (look === null) return null;
    for (let attempt = 1; ; attempt += 1) {
      const id = await look().catch(() => null);
      if (id !== null || attempt === ATTEMPTS) return id;
      await sleep(RETRY_MS);
    }
  };
}
