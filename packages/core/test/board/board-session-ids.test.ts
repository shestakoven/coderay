import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CardEngine, CardRecord } from '@ide/protocol';
import { AccountStore } from '../../src/accounts/account-store';
import { opencodeCommand, type OpencodeCommand } from '../../src/agent/opencode/command';
import { gitBranch, sessionIdFinder, type SessionSearch } from '../../src/board/board-session-ids';
import { isolateGit, makeRepo, sh } from '../git/fixture';
import { tempDir } from '../helpers';

const births = vi.hoisted(() => new Map<string, number>());

// The finder waits between attempts; the test counts the waits instead of sitting through them.
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => {}) }));
// A file's creation time cannot be set on every platform: the test says when each rollout was born.
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: async (path: string, ...rest: unknown[]) => {
      const born = births.get(path);
      return born === undefined ? (actual.stat as (...args: unknown[]) => unknown)(path, ...rest) : { birthtimeMs: born };
    },
  };
});

isolateGit();

const STARTED_AT = Date.now();
const COMMANDS = { claude: { command: '/fake/claude', args: [] }, codex: { command: '/fake/codex', args: [] }, shell: '/bin/sh' };

const card = (engine: CardEngine, accountId: string | null): CardRecord => ({
  id: 'c1', title: 'task', titleSource: 'default', engine, accountId, model: null, permission: 'cli', engineSessionId: null, workTop: null, createdAt: 1,
});

// opencode 1.19's `session list --format json`: an array of these.
const listed = (id: string, created: number) => ({ id, title: `Session ${id}`, updated: created + 10, created, projectId: 'global', directory: '/work/project' });

const FAKE_OPENCODE = `
import { appendFileSync, readFileSync } from 'node:fs';
const dir = __DIR__;
appendFileSync(dir + '/calls.jsonl', JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), xdg: process.env.XDG_DATA_HOME ?? null }) + '\\n');
const calls = readFileSync(dir + '/calls.jsonl', 'utf8').trim().split('\\n').length;
const outputs = JSON.parse(readFileSync(dir + '/outputs.json', 'utf8'));
const out = outputs[Math.min(calls, outputs.length) - 1];
if (out === null) {
  process.stderr.write('database is locked');
  process.exit(1);
}
process.stdout.write(out);
`;

interface Call {
  argv: string[];
  cwd: string;
  xdg: string | null;
}

// A script that prints the n-th output on its n-th call (the last one afterwards); null makes it fail.
function fakeOpencode(outputs: (string | null)[]): { command: OpencodeCommand; calls: () => Call[] } {
  const dir = tempDir('ide-fake-opencode-');
  writeFileSync(join(dir, 'outputs.json'), JSON.stringify(outputs));
  const script = join(dir, 'opencode.mjs');
  writeFileSync(script, FAKE_OPENCODE.replace('__DIR__', JSON.stringify(dir)));
  const log = join(dir, 'calls.jsonl');
  return {
    command: opencodeCommand(script),
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Call) : []),
  };
}

function setup(over: Partial<Omit<SessionSearch, 'held'>> & { held?: string[] } = {}) {
  const home = tempDir('ide-board-ids-home-');
  const root = tempDir('ide-board-ids-root-');
  const accounts: Record<'codex' | 'opencode', AccountStore> = {
    codex: new AccountStore({ home, engine: 'codex', logout: async () => {} }),
    opencode: new AccountStore({ home, engine: 'opencode', logout: async () => {} }),
  };
  const addAccount = (engine: 'codex' | 'opencode'): string => {
    const id = randomUUID();
    accounts[engine].add({ id, email: `${engine}@example.test`, createdAt: 1 });
    return id;
  };
  const { held = [], ...rest } = over;
  const find = (commands: SessionSearch['commands'] = over.commands ?? COMMANDS) =>
    sessionIdFinder({ root, commands, accounts, held: () => new Set(held), ...rest });
  return { root, accounts, addAccount, find };
}

const SESSION_NAME = (id: string) => `rollout-2026-11-06T01-02-03-${id}.jsonl`;

// Writes a rollout file under a day folder of today plus `offset` days, born at STARTED_AT plus `born`.
function rollout(sessions: string, offset: number, id: string, born: number, at = STARTED_AT): string {
  const day = new Date();
  day.setDate(day.getDate() + offset);
  const dir = join(sessions, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, SESSION_NAME(id)), '{}\n');
  births.set(join(dir, SESSION_NAME(id)), at + born);
  return dir;
}

beforeEach(() => {
  births.clear();
  vi.mocked(sleep).mockClear();
});

describe('gitBranch', () => {
  it('names the branch checked out in a repository', async () => {
    const root = await makeRepo({ 'a.txt': 'a' });
    expect(await gitBranch(root)).toBe('main');
    sh(root, 'checkout', '-q', '-b', 'feat/board');
    expect(await gitBranch(root)).toBe('feat/board');
  });

  it('is null outside a repository, in a missing directory and on a detached HEAD', async () => {
    const root = await makeRepo({ 'a.txt': 'a' });
    sh(root, 'checkout', '-q', '--detach');
    expect(await gitBranch(root)).toBeNull();
    expect(await gitBranch(tempDir('ide-not-a-repo-'))).toBeNull();
    expect(await gitBranch(join(root, 'missing'))).toBeNull();
  });
});

describe('sessionIdFinder for opencode', () => {
  it('takes the newest session created since the card started that no other card holds', async () => {
    const h = setup({ held: ['ses_held'] });
    const account = h.addAccount('opencode');
    const cli = fakeOpencode([JSON.stringify([
      listed('ses_mid', STARTED_AT + 200), listed('ses_held', STARTED_AT + 900), listed('ses_new', STARTED_AT + 500), listed('ses_old', STARTED_AT - 1),
      { created: STARTED_AT + 9000 }, { id: 'ses_text', created: String(STARTED_AT + 9000) }, null, 'ses_str',
    ])]);

    const id = await h.find({ ...COMMANDS, opencode: cli.command })(card('opencode', account), STARTED_AT);

    expect(id).toBe('ses_new');
    expect(cli.calls()).toEqual([
      { argv: ['session', 'list', '--format', 'json', '-n', '5'], cwd: h.root, xdg: join(h.accounts.opencode.homeDir(account)!, 'data') },
    ]);
  });

  it('asks again while the CLI has not written the session down, and counts a session created at the start', async () => {
    const h = setup();
    const cli = fakeOpencode(['[]', JSON.stringify([listed('ses_old', STARTED_AT - 1)]), JSON.stringify([listed('ses_late', STARTED_AT)])]);

    const id = await h.find({ ...COMMANDS, opencode: cli.command })(card('opencode', null), STARTED_AT);

    expect(id).toBe('ses_late');
    expect(cli.calls()).toHaveLength(3);
    expect(vi.mocked(sleep).mock.calls).toEqual([[2000], [2000]]);
  });

  it('gives up with null after five attempts', async () => {
    const h = setup({ held: ['ses_held'] });
    const cli = fakeOpencode([JSON.stringify([listed('ses_held', STARTED_AT + 1), listed('ses_old', STARTED_AT - 1)])]);

    expect(await h.find({ ...COMMANDS, opencode: cli.command })(card('opencode', null), STARTED_AT)).toBeNull();

    expect(cli.calls()).toHaveLength(5);
    expect(vi.mocked(sleep)).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['the CLI fails', null],
    ['it prints text that is not JSON', 'Error: no such column: project_id'],
    ['it prints something that is not a list', '{"id":"ses_new","created":9999999999999}'],
    ['its entries lack an id or a numeric created', JSON.stringify([{ created: 9_999_999_999_999 }, { id: 'ses_text', created: '9999999999999' }, null, 'ses_str'])],
  ])('is null when %s', async (_name, output) => {
    const h = setup();
    const cli = fakeOpencode([output]);

    expect(await h.find({ ...COMMANDS, opencode: cli.command })(card('opencode', null), STARTED_AT)).toBeNull();
    expect(cli.calls()).toHaveLength(5);
  });
});

describe('sessionIdFinder for codex', () => {
  it("takes the newest rollout born since the card started that no other card holds, from the account's sessions folder", async () => {
    const [held, fresh, mid, old] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const h = setup({ held: [held] });
    const account = h.addAccount('codex');
    const sessions = join(h.accounts.codex.homeDir(account)!, 'sessions');
    rollout(sessions, 0, mid, 200);
    rollout(sessions, 0, held, 900);
    rollout(sessions, 0, fresh, 500);
    const today = rollout(sessions, 0, old, -1);
    writeFileSync(join(today, 'notes.txt'), 'x');
    writeFileSync(join(today, 'rollout-2026-11-06T01-02-03-not-an-id.jsonl'), '{}\n');
    births.set(join(today, 'rollout-2026-11-06T01-02-03-not-an-id.jsonl'), STARTED_AT + 5000);
    const prefixed = join(today, `backup-${SESSION_NAME(randomUUID())}`);
    writeFileSync(prefixed, '{}\n');
    births.set(prefixed, STARTED_AT + 6000);
    const finder = (taken: string[]) => sessionIdFinder({ root: h.root, commands: COMMANDS, accounts: h.accounts, held: () => new Set(taken) });

    expect(await h.find()(card('codex', account), STARTED_AT)).toBe(fresh);
    expect(await finder([held, fresh, mid])(card('codex', account), STARTED_AT)).toBeNull();
    const edge = randomUUID();
    rollout(sessions, 0, edge, 0);
    expect(await finder([held, fresh, mid])(card('codex', account), STARTED_AT)).toBe(edge);
  });

  it("reads a System card's sessions from the CODEX_HOME of the command, in the day folders either side of today", async () => {
    const h = setup();
    const codexHome = tempDir('ide-codex-home-');
    const sessions = join(codexHome, 'sessions');
    const [yesterday, tomorrow] = [randomUUID(), randomUUID()];
    rollout(sessions, -1, yesterday, 100);
    rollout(sessions, 1, tomorrow, 200);
    const commands = { ...COMMANDS, codex: { command: '/fake/codex', args: [], env: { CODEX_HOME: codexHome } } };

    expect(await h.find(commands)(card('codex', null), STARTED_AT)).toBe(tomorrow);
    const held = sessionIdFinder({ root: h.root, commands, accounts: h.accounts, held: () => new Set([tomorrow]) });
    expect(await held(card('codex', null), STARTED_AT)).toBe(yesterday);
  });

  it('names the day folders with two digits for the month and the day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.setSystemTime(new Date(2026, 2, 5, 12));
    const startedAt = Date.now();
    const h = setup();
    const account = h.addAccount('codex');
    const id = randomUUID();

    const dir = rollout(join(h.accounts.codex.homeDir(account)!, 'sessions'), 0, id, 100, startedAt);

    expect(dir.endsWith(join('2026', '03', '05'))).toBe(true);
    expect(await h.find()(card('codex', account), startedAt)).toBe(id);
  });

  it('is null when the account has no sessions folder', async () => {
    const h = setup();
    const account = h.addAccount('codex');

    expect(await h.find()(card('codex', account), STARTED_AT)).toBeNull();
  });
});

describe('sessionIdFinder with nothing to ask', () => {
  it('is null for claude and terminal cards, a missing CLI and an engine without accounts, without running anything', async () => {
    const h = setup();
    const cli = fakeOpencode([JSON.stringify([listed('ses_new', STARTED_AT + 1)])]);
    const commands = { claude: COMMANDS.claude, shell: '/bin/sh', opencode: cli.command };
    const find = h.find(commands);

    expect(await find(card('claude', null), STARTED_AT)).toBeNull();
    expect(await find(card('shell', null), STARTED_AT)).toBeNull();
    expect(await find(card('codex', null), STARTED_AT)).toBeNull();
    expect(await h.find({ claude: COMMANDS.claude, shell: '/bin/sh' })(card('opencode', null), STARTED_AT)).toBeNull();
    expect(await setup({ accounts: {} }).find(commands)(card('opencode', randomUUID()), STARTED_AT)).toBeNull();
    expect(cli.calls()).toEqual([]);
    expect(vi.mocked(sleep)).not.toHaveBeenCalled();
  });
});
