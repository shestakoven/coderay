import { appendFileSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardEngine } from '@ide/protocol';
import { AccountStore } from '../../src/accounts/account-store';
import { BoardControl } from '../../src/board/board-control';
import { BoardSessions } from '../../src/board/board-sessions';
import { BoardStore } from '../../src/board/board-store';
import type { CardCommands } from '../../src/board/card-launch';
import { CardControlStore } from '../../src/board/card-control-store';
import type { BoardEvent, StatusSignal } from '../../src/board/card-status';
import { transcriptPath } from '../../src/board/context-use';
import { LaunchSettingsStore } from '../../src/board/launch-settings';
import { DatabaseSync } from '../../src/store/sqlite';
import type { TerminalService } from '../../src/terminal/terminal-service';
import { isolateGit, makeRepo } from '../git/fixture';
import { tempDir } from '../helpers';

vi.mock('../../src/accounts/shared-config', () => ({ linkSharedConfig: vi.fn() }));

isolateGit();

const COMMANDS: CardCommands = {
  claude: { command: '/fake/claude', args: [] },
  codex: { command: '/fake/codex', args: [] },
  opencode: { command: '/fake/opencode', args: [] },
  shell: '/bin/sh',
};

interface Rig {
  sessions: BoardSessions;
  control: BoardControl;
  accounts: AccountStore;
  opencodeAccounts: AccountStore;
  codexAccounts: AccountStore;
  columnId: string;
  root: string;
  /** What the owner's own homes are for this test: System cards read here. */
  system: { claude: string; codex: string; data: string; cache: string };
}

async function rig(): Promise<Rig> {
  const root = await makeRepo({ 'src/a.ts': 'export const a = 1;\n' });
  const home = tempDir('ide-ctx-home-');
  const system = { claude: tempDir('ide-ctx-claude-'), codex: tempDir('ide-ctx-codex-'), data: tempDir('ide-ctx-data-'), cache: tempDir('ide-ctx-cache-') };
  vi.stubEnv('CLAUDE_CONFIG_DIR', system.claude);
  vi.stubEnv('CODEX_HOME', system.codex);
  vi.stubEnv('XDG_DATA_HOME', system.data);
  vi.stubEnv('XDG_CACHE_HOME', system.cache);
  const terminals = { open: vi.fn(), input: vi.fn(), close: vi.fn(async () => {}) } as unknown as TerminalService;
  const board = new BoardStore({ path: join(home, 'board.json') });
  const accounts = new AccountStore({ home, engine: 'claude', logout: async () => {} });
  const opencodeAccounts = new AccountStore({ home, engine: 'opencode', logout: async () => {} });
  const codexAccounts = new AccountStore({ home, engine: 'codex', logout: async () => {} });
  let control!: BoardControl;
  const sessions = new BoardSessions({
    root, store: board, settings: new LaunchSettingsStore({ home, root }), terminals, accounts: { claude: accounts, codex: codexAccounts, opencode: opencodeAccounts }, commands: COMMANDS, runDir: join(home, 'run'),
    hookTarget: { url: 'http://127.0.0.1:1/board-event', secret: 'secret' }, findSessionId: async () => null, branchOf: async () => 'main',
    mcpUrl: () => 'http://127.0.0.1:4321/board-mcp', control: (cardId) => control.control(cardId), pending: (cardId) => control.pending(cardId),
  });
  control = new BoardControl({
    root, store: new CardControlStore({ path: join(home, 'board-control.json') }), sessions, indexed: () => new Set(['src/a.ts']), edges: () => [], indexReady: () => true,
    now: () => 1_000,
  });
  return { sessions, control, accounts, opencodeAccounts, codexAccounts, columnId: board.read().columns[0]!.id, root, system };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(0);
}

async function startCard(r: Rig, engine: CardEngine = 'claude', accountId: string | null = null): Promise<string> {
  const id = await r.sessions.start(r.columnId, { engine, accountId, model: engine === 'claude' ? 'claude-sonnet-4-5' : null }, 100, 30);
  r.sessions.connected(id);
  return id;
}

async function send(r: Rig, cardId: string, signal: StatusSignal, extra: Partial<BoardEvent> = {}): Promise<void> {
  r.sessions.event({ cardId, signal, ...extra });
  await settle();
}

// Real file reads that are still running when a test's last call returns have ended after these.
async function drainIo(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await stat(tmpdir());
}

const sessionOf = (r: Rig, id: string): string => r.sessions.record(id)!.engineSessionId!;
const contextOf = (r: Rig, id: string) => r.control.control(id).context;
const used = (total: number) => ({ used: total, window: 200_000 });

// One assistant request that took `total` tokens of the context.
const request = (total: number) => ({
  type: 'assistant', isSidechain: false, message: { id: `msg_${total}`, role: 'assistant', model: 'claude-sonnet-5-5', usage: { input_tokens: total - 2_000, cache_creation_input_tokens: 1_000, cache_read_input_tokens: 1_000 } },
});

function write(path: string, lines: unknown[], append = false): void {
  mkdirSync(dirname(path), { recursive: true });
  (append ? appendFileSync : writeFileSync)(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
}

function opencodeDb(path: string, session: string, total: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)');
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('m1', session, 1, 1, JSON.stringify({ role: 'assistant', providerID: 'p1', modelID: 'm1', tokens: { total } }));
  db.close();
}

function modelsCache(cacheHome: string, context: number): void {
  const path = join(cacheHome, 'opencode', 'models.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ p1: { models: { m1: { limit: { context } } } } }));
}

// A card on the owner's default model: it has no model of its own.
async function startDefaultCard(r: Rig): Promise<string> {
  const id = await r.sessions.start(r.columnId, { engine: 'claude', accountId: null, model: null }, 100, 30);
  r.sessions.connected(id);
  return id;
}

// One request of a model, the way a transcript names it.
const requestOf = (total: number, model: string) => ({ ...request(total), message: { ...request(total).message, model } });

const claudeFile = (r: Rig, id: string, dir = r.system.claude): string => transcriptPath(dir, r.root, sessionOf(r, id));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('context use of a card', () => {
  it('is read after the turn end wait, not at the turn end', async () => {
    const r = await rig();
    const id = await startCard(r);
    write(claudeFile(r, id), [request(10_000)]);

    await send(r, id, 'turn-end');
    expect(contextOf(r, id)).toBeNull();
    await vi.advanceTimersByTimeAsync(300);
    write(claudeFile(r, id), [request(50_000)], true);

    await vi.waitFor(() => expect(contextOf(r, id)).toEqual(used(50_000)), { timeout: 5000 });
  });

  it('is read at once when a stopped card resumes', async () => {
    const r = await rig();
    const id = await startCard(r);
    write(claudeFile(r, id), [request(42_000)]);
    await r.sessions.stop(id);
    expect(contextOf(r, id)).toBeNull();

    const before = Date.now();
    await r.sessions.resume(id, 100, 30);
    await vi.waitFor(() => expect(contextOf(r, id)).toEqual(used(42_000)), { timeout: 5000, interval: 1 });
    expect(Date.now() - before).toBeLessThan(500);
  });

  it('is dropped with a new conversation, and a read still running does not bring it back', async () => {
    const r = await rig();
    const id = await startCard(r);
    write(claudeFile(r, id), [request(42_000)]);
    await send(r, id, 'turn-end');
    await vi.waitFor(() => expect(contextOf(r, id)).toEqual(used(42_000)), { timeout: 5000 });

    await r.sessions.stop(id);
    await r.sessions.restart(id, 100, 30);
    expect(contextOf(r, id)).toBeNull();

    write(claudeFile(r, id), [request(7_000)]);
    await r.sessions.stop(id);
    await r.sessions.resume(id, 100, 30);
    await r.sessions.stop(id);
    await r.sessions.restart(id, 100, 30);
    await drainIo();
    expect(contextOf(r, id)).toBeNull();
  });

  it("takes the window of a card on the default model from the model its transcript names", async () => {
    const r = await rig();
    const id = await startDefaultCard(r);
    expect(r.sessions.record(id)!.model).toBeNull();
    write(claudeFile(r, id), [requestOf(114_600, 'claude-opus-5-5')]);

    await send(r, id, 'turn-end');
    await vi.advanceTimersByTimeAsync(1_000);

    await vi.waitFor(() => expect(contextOf(r, id)).toEqual({ used: 114_600, window: 1_000_000 }), { timeout: 5000 });
  });

  it('logs a model whose window it does not know once per card, with the model id', async () => {
    const lines: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
    const r = await rig();
    const first = await startDefaultCard(r);
    const second = await startDefaultCard(r);
    write(claudeFile(r, first), [requestOf(60_000, 'claude-opus-5-6')]);
    write(claudeFile(r, second), [requestOf(70_000, 'claude-opus-5-6')]);

    await send(r, first, 'turn-end');
    await send(r, second, 'turn-end');
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect([contextOf(r, first), contextOf(r, second)]).toEqual([{ used: 60_000, window: null, model: 'claude-opus-5-6' }, { used: 70_000, window: null, model: 'claude-opus-5-6' }]), { timeout: 5000 });
    write(claudeFile(r, first), [requestOf(65_000, 'claude-opus-5-6')], true);
    await send(r, first, 'turn-end');
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(contextOf(r, first)).toMatchObject({ used: 65_000 }), { timeout: 5000 });
    await drainIo();

    const about = lines.filter((line) => line.includes('claude-opus-5-6'));
    expect(about).toHaveLength(2);
    expect(about.filter((line) => line.includes(first))).toHaveLength(1);
    expect(about.filter((line) => line.includes(second))).toHaveLength(1);
  });

  it("follows the session id claude reports after /clear: the earlier conversation's use leaves at once, the new transcript is read", async () => {
    const r = await rig();
    const id = await startCard(r);
    write(claudeFile(r, id), [request(90_000)]);
    await send(r, id, 'turn-end');
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(contextOf(r, id)).toEqual(used(90_000)), { timeout: 5000 });

    await send(r, id, 'prompt', { sessionId: 'after-clear', prompt: 'hi' });
    await drainIo();
    expect(sessionOf(r, id)).toBe('after-clear');
    expect(contextOf(r, id)).toBeNull();

    write(transcriptPath(r.system.claude, r.root, 'after-clear'), [request(12_000)]);
    await send(r, id, 'turn-end', { sessionId: 'after-clear' });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(contextOf(r, id)).toEqual(used(12_000)), { timeout: 5000 });
  });

  it("reads the files of the card's engine under its own home: System's, or a signed account's", async () => {
    const r = await rig();
    const account = randomUUID();
    r.accounts.add({ id: account, email: 'work@example.test', createdAt: 1 });
    const signed = await startCard(r, 'claude', account);
    write(claudeFile(r, signed, r.accounts.home(account).dir!), [request(30_000)]);
    write(claudeFile(r, signed), [request(90_000)]);

    const codex = await startCard(r, 'codex');
    const info = { last_token_usage: { total_tokens: 60_000 }, total_token_usage: { total_tokens: 99_000 }, model_context_window: 258_400 };
    write(join(r.system.codex, 'sessions', '2026', '11', '06', 'rollout-2026-11-06T10-00-00-cx-1.jsonl'), [{ type: 'event_msg', payload: { type: 'token_count', info, rate_limits: null } }]);

    const opencode = await startCard(r, 'opencode');
    mkdirSync(join(r.system.data, 'opencode'), { recursive: true });
    const db = new DatabaseSync(join(r.system.data, 'opencode', 'opencode.db'));
    db.exec('CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)');
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('m1', 'oc-1', 1, 1, JSON.stringify({ role: 'assistant', tokens: { total: 20_000 } }));
    db.close();

    await send(r, signed, 'turn-end');
    await send(r, codex, 'turn-end', { sessionId: 'cx-1' });
    await send(r, opencode, 'turn-end', { sessionId: 'oc-1' });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect([contextOf(r, signed), contextOf(r, codex), contextOf(r, opencode)]).toEqual([used(30_000), { used: 60_000, window: 258_400 }, { used: 20_000, window: null }]), { timeout: 5000 });
  });
  it("takes an opencode card's window from the models cache of its own home: System's or a signed account's", async () => {
    const r = await rig();
    const account = randomUUID();
    r.opencodeAccounts.add({ id: account, email: 'oc@example.test', createdAt: 1 });
    const home = r.opencodeAccounts.home(account);
    const signed = await startCard(r, 'opencode', account);
    const system = await startCard(r, 'opencode');
    opencodeDb(join(home.env.XDG_DATA_HOME!, 'opencode', 'opencode.db'), 'oc-1', 150_000);
    modelsCache(home.env.XDG_CACHE_HOME!, 1_000_000);
    opencodeDb(join(r.system.data, 'opencode', 'opencode.db'), 'oc-2', 150_000);
    modelsCache(r.system.cache, 500_000);

    await send(r, signed, 'turn-end', { sessionId: 'oc-1' });
    await send(r, system, 'turn-end', { sessionId: 'oc-2' });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect([contextOf(r, signed), contextOf(r, system)]).toEqual([{ used: 150_000, window: 1_000_000 }, { used: 150_000, window: 500_000 }]), { timeout: 5000 });
  });

  it("finds a codex card's rollout once per session, and again when the file is gone", async () => {
    const r = await rig();
    const codex = await startCard(r, 'codex');
    const count = (total: number) => ({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: total }, model_context_window: 258_400 }, rate_limits: null } });
    const rollout = (day: string, session: string) => join(r.system.codex, 'sessions', '2026', '11', day, `rollout-2026-11-${day}T10-00-00-${session}.jsonl`);
    const at = (path: string, time: string) => utimesSync(path, new Date(time), new Date(time));
    const shown = (total: number) => vi.waitFor(() => expect(contextOf(r, codex)).toEqual({ used: total, window: 258_400 }), { timeout: 5000 });
    const turnEnd = async (session: string) => {
      await send(r, codex, 'turn-end', { sessionId: session });
      await vi.advanceTimersByTimeAsync(1_000);
    };
    const first = rollout('06', 'cx-1');
    const later = rollout('07', 'cx-1');
    write(first, [count(60_000)]);
    await turnEnd('cx-1');
    await shown(60_000);

    // A walk of the sessions tree would now find the newer file; the card keeps reading the one it found.
    write(first, [count(70_000)], true);
    write(later, [count(90_000)]);
    at(first, '2026-11-06T10:00:00Z');
    at(later, '2026-11-07T10:00:00Z');
    await turnEnd('cx-1');
    await shown(70_000);

    rmSync(first);
    await turnEnd('cx-1');
    await shown(90_000);

    write(rollout('07', 'cx-2'), [count(33_000)]);
    await turnEnd('cx-2');
    await shown(33_000);
  });

  it("looks a codex card's rollout up again in the new home after an account switch", async () => {
    const r = await rig();
    const account = randomUUID();
    r.codexAccounts.add({ id: account, email: 'work@example.test', createdAt: 1 });
    const codex = await startCard(r, 'codex');
    const count = (total: number) => ({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: total }, model_context_window: 258_400 }, rate_limits: null } });
    const name = 'rollout-2026-11-06T10-00-00-cx-1.jsonl';
    const day = (home: string) => join(home, 'sessions', '2026', '11', '06', name);
    const shown = (total: number) => vi.waitFor(() => expect(contextOf(r, codex)).toEqual({ used: total, window: 258_400 }), { timeout: 5000 });
    const turnEnd = async () => {
      await send(r, codex, 'turn-end', { sessionId: 'cx-1' });
      await vi.advanceTimersByTimeAsync(1_000);
    };
    write(day(r.system.codex), [count(60_000)]);
    await turnEnd();
    await shown(60_000);

    await r.sessions.switchAccount(codex, account, 90, 20);

    // The carried copy goes on in the new home; System's stays as it was and must no longer be read.
    const carried = day(r.codexAccounts.home(account).dir!);
    write(carried, [count(80_000)], true);
    await turnEnd();
    await shown(80_000);
  });
});

