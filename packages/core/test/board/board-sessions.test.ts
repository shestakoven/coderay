import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type Mock } from 'vitest';
import { MAX_TYPED } from '@ide/protocol';
import type { BoardView, CardEngine, CardRecord, CardStatus, EngineId } from '@ide/protocol';
import { AccountStore } from '../../src/accounts/account-store';
import { linkSharedConfig } from '../../src/accounts/shared-config';
import { BoardSessions } from '../../src/board/board-sessions';
import { BoardError, BoardStore } from '../../src/board/board-store';
import type { CardCommands } from '../../src/board/card-launch';
import type { BoardEvent, StatusSignal } from '../../src/board/card-status';
import { LaunchSettingsStore } from '../../src/board/launch-settings';
import { TerminalService, type PtyProcess, type PtySpawnOptions } from '../../src/terminal/terminal-service';
import { isolateGit, makeRepo, sh } from '../git/fixture';
import { tempDir } from '../helpers';

isolateGit();

vi.mock('../../src/accounts/shared-config', () => ({ linkSharedConfig: vi.fn() }));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MCP_URL = 'http://127.0.0.1:4321/board-mcp';
// 32 random bytes as base64url, without padding.
const CARD_TOKEN = /^[A-Za-z0-9_-]{43}$/;

const COMMANDS: CardCommands = {
  claude: { command: '/fake/claude', args: [] },
  codex: { command: '/fake/codex', args: [] },
  opencode: { command: '/fake/opencode', args: [] },
  shell: '/bin/sh',
};

class FakePty implements PtyProcess {
  dataListener: (data: string) => void = () => {};
  exitListener: (exit: { exitCode: number; signal?: number }) => void = () => {};
  writes: string[] = [];
  kills: string[] = [];
  onKill: (() => void) | undefined;
  // A process that takes its time: kill() is recorded but it stays alive until exit().
  holdKill = false;
  private dead = false;
  constructor(
    readonly file: string,
    readonly args: string[],
    readonly options: PtySpawnOptions,
  ) {}
  onData(listener: (data: string) => void) {
    this.dataListener = listener;
  }
  onExit(listener: (exit: { exitCode: number; signal?: number }) => void) {
    this.exitListener = listener;
  }
  write(data: string) {
    this.writes.push(data);
  }
  resize() {}
  // Any signal stops it, so a wrong signal shows in `kills` instead of hanging the test on the kill grace period.
  kill(signal: NodeJS.Signals) {
    this.kills.push(signal);
    this.onKill?.();
    if (!this.holdKill) this.exit(0);
  }
  get exited(): boolean {
    return this.dead;
  }
  exit(code: number) {
    if (this.dead) return;
    this.dead = true;
    this.exitListener({ exitCode: code });
  }
}

interface Harness {
  sessions: BoardSessions;
  open: () => BoardSessions;
  store: BoardStore;
  settings: LaunchSettingsStore;
  terminals: TerminalService;
  accounts: Record<EngineId, AccountStore>;
  ptys: FakePty[];
  changes: BoardView[];
  findSessionId: Mock<(card: CardRecord, startedAt: number) => Promise<string | null>>;
  branchOf: Mock<(cwd: string) => Promise<string | null>>;
  columnId: string;
  runDir: string;
  root: string;
}

function setup(options: { commands?: CardCommands; quietMs?: number; onTokenDropped?: (cardId: string) => void; root?: string } = {}): Harness {
  const home = tempDir('ide-board-sessions-home-');
  const root = options.root ?? tempDir('ide-board-sessions-root-');
  const runDir = join(home, 'run');
  const ptys: FakePty[] = [];
  const terminals = new TerminalService({
    root,
    shell: '/bin/sh',
    env: { PATH: '/bin' },
    spawnPty: (file, args, spawnOptions) => {
      const pty = new FakePty(file, args, spawnOptions);
      ptys.push(pty);
      return pty;
    },
  });
  const store = new BoardStore({ path: join(home, 'board.json') });
  const settings = new LaunchSettingsStore({ home, root });
  const accounts = Object.fromEntries(
    (['claude', 'codex', 'opencode'] as const).map((engine) => [engine, new AccountStore({ home, engine, logout: async () => {} })]),
  ) as Record<EngineId, AccountStore>;
  const findSessionId = vi.fn<(card: CardRecord, startedAt: number) => Promise<string | null>>(async () => null);
  const branchOf = vi.fn<(cwd: string) => Promise<string | null>>(async (cwd) => (cwd === '/work/tree' ? 'feat/tree' : null));
  const open = () => new BoardSessions({
    root, store, settings, terminals, accounts, commands: options.commands ?? COMMANDS, runDir,
    hookTarget: { url: 'http://127.0.0.1:1/board-event', secret: 'secret' }, findSessionId, branchOf, quietMs: options.quietMs,
    mcpUrl: () => MCP_URL, onTokenDropped: options.onTokenDropped,
  });
  const sessions = open();
  const changes: BoardView[] = [];
  sessions.onChange((board) => changes.push(structuredClone(board)));
  return { sessions, open, store, settings, terminals, accounts, ptys, changes, findSessionId, branchOf, columnId: store.read().columns[0]!.id, runDir, root };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(0);
}

const startCard = (h: Harness, engine: CardEngine = 'claude'): Promise<string> =>
  h.sessions.start(h.columnId, { engine, accountId: null, model: null }, 100, 30);

async function send(h: Harness, cardId: string, signal: StatusSignal, extra: Partial<BoardEvent> = {}): Promise<void> {
  h.sessions.event({ cardId, signal, ...extra });
  await settle();
}

async function type(h: Harness, cardId: string, data: string): Promise<void> {
  h.sessions.input(cardId, data);
  await settle();
}

const cardOf = (h: Harness, id: string) => h.sessions.view().cards[id]!;
const statusOf = (h: Harness, id: string): CardStatus => cardOf(h, id).status;

function addAccount(h: Harness, engine: EngineId): string {
  const id = randomUUID();
  h.accounts[engine].add({ id, email: `${engine}@example.test`, createdAt: 1 });
  return id;
}

const runFiles = (h: Harness): string[] => (existsSync(h.runDir) ? readdirSync(h.runDir).sort() : []);

const links = () => vi.mocked(linkSharedConfig).mock.calls.map(([engine, dir]) => [engine, dir]);

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(linkSharedConfig).mockReset();
  vi.mocked(linkSharedConfig).mockReturnValue({ linked: [], kept: [] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('BoardSessions', () => {
  it('starts a claude card with a pinned session id and the account it was given', async () => {
    const h = setup();
    const account = addAccount(h, 'claude');
    const otherDefault = addAccount(h, 'claude');
    h.settings.save('project', { permission: 'edits', defaultAccounts: { claude: otherDefault } });

    const id = await h.sessions.start(h.columnId, { engine: 'claude', accountId: account, model: 'opus' }, 120, 40);

    const card = cardOf(h, id);
    expect(card).toMatchObject({
      engine: 'claude', title: 'claude', titleSource: 'default', accountId: account, model: 'opus', permission: 'edits', status: 'idle', workdir: null,
    });
    expect(card.engineSessionId).toMatch(UUID);
    expect(h.store.read().cards[id]!.engineSessionId).toBe(card.engineSessionId);
    expect(h.sessions.view().columns.find((column) => column.id === h.columnId)!.cardIds).toEqual([id]);

    const settingsPath = join(h.runDir, `board-${id}.settings.json`);
    expect(existsSync(settingsPath)).toBe(true);
    expect(h.ptys).toHaveLength(1);
    expect(h.ptys[0]).toMatchObject({
      file: '/fake/claude',
      args: ['--session-id', card.engineSessionId, '--model', 'opus', '--permission-mode', 'acceptEdits', '--settings', settingsPath, '--mcp-config', join(h.runDir, `board-${id}.mcp.json`)],
      options: { cols: 120, rows: 40, cwd: h.root, env: { CLAUDE_CONFIG_DIR: h.accounts.claude.homeDir(account) } },
    });
    expect(h.terminals.snapshot()).toMatchObject([{ id, kind: 'board', title: 'claude', exited: false }]);
    expect(links()).toEqual([['claude', h.accounts.claude.homeDir(account)]]);
    expect(h.changes.at(-1)!.cards[id]!.status).toBe('idle');
  });

  it('null starts under System even when the project has a default and the engine an active account', async () => {
    const h = setup();
    const account = addAccount(h, 'codex');
    h.accounts.codex.setActive(account);
    h.settings.save('project', { defaultAccounts: { codex: account } });

    const id = await startCard(h, 'codex');

    expect(cardOf(h, id).accountId).toBeNull();
    expect(h.ptys[0]!.options.env.CODEX_HOME).not.toBe(h.accounts.codex.homeDir(account));
    expect(links()).toEqual([]);
  });

  it('refuses a start whose CLI or account is gone', async () => {
    const h = setup({ commands: { claude: COMMANDS.claude, shell: '/bin/sh' } });
    const gone = addAccount(h, 'claude');
    await h.accounts.claude.remove(gone);

    await expect(h.sessions.start(h.columnId, { engine: 'codex', accountId: null, model: null }, 80, 24)).rejects.toThrow('codex is not installed.');
    await expect(h.sessions.start(h.columnId, { engine: 'claude', accountId: gone, model: null }, 80, 24)).rejects.toThrow('That account no longer exists.');

    expect(h.ptys).toHaveLength(0);
    expect(h.terminals.snapshot()).toEqual([]);
    for (const card of Object.values(h.sessions.view().cards)) expect(card.status).toBe('stopped');
  });

  it('loads every card as stopped', async () => {
    const h = setup();
    const live = await startCard(h, 'claude');
    const stored = h.store.addCard(h.columnId, {
      title: 'Older', titleSource: 'owner', engine: 'codex', accountId: null, model: null, permission: 'cli', engineSessionId: 'thread-1',
    }).id;
    expect(statusOf(h, live)).toBe('idle');

    const { cards, columns } = h.open().view();

    expect(Object.keys(cards).sort()).toEqual([live, stored].sort());
    expect(Object.values(cards).map((card) => card.status)).toEqual(['stopped', 'stopped']);
    expect(cards[stored]).toMatchObject({ title: 'Older', engineSessionId: 'thread-1', workdir: null });
    expect(columns).toEqual(h.store.read().columns);
  });

  it('follows the hook events', async () => {
    const root = await makeRepo({ 'a.ts': 'a' });
    const tree = tempDir('ide-board-tree-');
    sh(root, 'worktree', 'add', '--detach', tree);
    const h = setup({ root });
    h.branchOf.mockImplementation(async (cwd) => (cwd === tree ? 'feat/tree' : null));
    const id = await startCard(h);
    h.changes.length = 0;

    await send(h, id, 'prompt', { prompt: 'Fix the login bug' });
    expect(statusOf(h, id)).toBe('working');
    await send(h, id, 'start');
    expect(statusOf(h, id)).toBe('working');
    await send(h, id, 'permission');
    expect(statusOf(h, id)).toBe('needs-you');
    await send(h, id, 'tool-done', { cwd: tree });
    expect(statusOf(h, id)).toBe('working');
    await vi.waitFor(() => expect(cardOf(h, id).workdir).toEqual({ path: tree, branch: 'feat/tree' }), { timeout: 5000 });
    expect(h.branchOf).toHaveBeenCalledWith(tree);
    expect(h.changes.at(-1)!.cards[id]!.workdir).toEqual({ path: tree, branch: 'feat/tree' });
    const heard = h.changes.length;
    await send(h, id, 'tool-done', { cwd: tree });
    await send(h, id, 'tool-done', { cwd: root });
    await vi.waitFor(() => expect(cardOf(h, id).workdir).toEqual({ path: root, branch: null }), { timeout: 5000 });
    expect(h.changes).toHaveLength(heard + 1);
    await send(h, id, 'turn-end');
    expect(statusOf(h, id)).toBe('unread');
    h.sessions.seen(id);
    expect(statusOf(h, id)).toBe('idle');
    await send(h, id, 'exit');
    expect(statusOf(h, id)).toBe('idle');
    h.sessions.exited(id, 0);
    expect(statusOf(h, id)).toBe('stopped');

    const seen = h.changes.map((board) => board.cards[id]!.status).filter((status, i, all) => status !== all[i - 1]);
    expect(seen).toEqual(['working', 'needs-you', 'working', 'unread', 'idle', 'stopped']);
  });

  it("names the card after the first prompt but not over the owner's name", async () => {
    const h = setup();
    const named = await startCard(h);
    const renamed = await startCard(h);
    const blank = await startCard(h);
    h.store.updateCard(renamed, { title: 'Release 2', titleSource: 'owner' });

    await send(h, named, 'prompt', { prompt: '\n  \nFix the login bug\nand the logout one' });
    await send(h, renamed, 'prompt', { prompt: 'Something else' });
    await send(h, blank, 'prompt', { prompt: ' \n\t' });

    expect(cardOf(h, named)).toMatchObject({ title: 'Fix the login bug', titleSource: 'prompt' });
    expect(cardOf(h, renamed)).toMatchObject({ title: 'Release 2', titleSource: 'owner' });
    expect(cardOf(h, blank)).toMatchObject({ title: 'claude', titleSource: 'default' });

    await send(h, named, 'prompt', { prompt: 'A second task' });
    expect(cardOf(h, named).title).toBe('Fix the login bug');
  });

  it('names a codex card after the prompt its turn-end reports', async () => {
    const h = setup();
    const id = await startCard(h, 'codex');
    await type(h, id, '\r');

    await send(h, id, 'turn-end', { prompt: ' \nFix the login bug\nand the logout one', sessionId: 'thread-1' });
    expect(cardOf(h, id)).toMatchObject({ title: 'Fix the login bug', titleSource: 'prompt', status: 'unread' });
    expect(h.changes.at(-1)!.cards[id]!.title).toBe('Fix the login bug');

    await send(h, id, 'turn-end', { prompt: 'A second task' });
    expect(cardOf(h, id).title).toBe('Fix the login bug');
  });

  it('marks an opencode card unread after the quiet period', async () => {
    const h = setup({ quietMs: 50 });
    const opencode = await startCard(h, 'opencode');
    const codex = await startCard(h, 'codex');
    const claude = await startCard(h, 'claude');
    const [opencodePty, , claudePty] = h.ptys;
    h.changes.length = 0;

    h.sessions.output(opencode, 'tick');
    await vi.advanceTimersByTimeAsync(200);
    expect(statusOf(h, opencode)).toBe('idle');
    expect(h.changes).toEqual([]);

    await type(h, opencode, 'fix it');
    expect(statusOf(h, opencode)).toBe('idle');
    await type(h, opencode, '\r');
    expect(statusOf(h, opencode)).toBe('working');
    expect(opencodePty!.writes).toEqual(['fix it', '\r']);

    h.sessions.output(opencode, 'tick');
    await vi.advanceTimersByTimeAsync(30);
    h.sessions.output(opencode, 'tick');
    await vi.advanceTimersByTimeAsync(30);
    expect(statusOf(h, opencode)).toBe('working');
    await vi.advanceTimersByTimeAsync(100);
    expect(statusOf(h, opencode)).toBe('unread');
    expect(h.changes.map((board) => board.cards[opencode]!.status)).toEqual(['working', 'unread']);

    await type(h, codex, 'go');
    await type(h, codex, '\r');
    expect(statusOf(h, codex)).toBe('working');
    await type(h, claude, '\r');
    expect(statusOf(h, claude)).toBe('idle');
    expect(claudePty!.writes).toEqual(['\r']);
    await send(h, claude, 'prompt');
    h.sessions.output(codex, 'tick');
    h.sessions.output(claude, 'tick');
    await vi.advanceTimersByTimeAsync(500);
    expect(statusOf(h, codex)).toBe('working');
    expect(statusOf(h, claude)).toBe('working');
    await send(h, codex, 'turn-end');
    expect(statusOf(h, codex)).toBe('unread');
  });

  it('stores the session id an engine reports', async () => {
    const h = setup();
    const startedAt = Date.now();
    const reported = await startCard(h, 'codex');
    const searched = await startCard(h, 'codex');
    const opencode = await startCard(h, 'opencode');
    const claude = await startCard(h, 'claude');
    const unfound = await startCard(h, 'codex');
    const pinned = cardOf(h, claude).engineSessionId;

    await send(h, reported, 'turn-end', { sessionId: 'thread-1' });
    expect(cardOf(h, reported).engineSessionId).toBe('thread-1');
    expect(h.store.read().cards[reported]!.engineSessionId).toBe('thread-1');

    // After /clear or /resume inside the CLI, claude's hooks report the session it moved to.
    expect(pinned).toMatch(UUID);
    await send(h, claude, 'prompt', { sessionId: 'after-clear' });
    expect(cardOf(h, claude).engineSessionId).toBe('after-clear');
    expect(h.store.read().cards[claude]!.engineSessionId).toBe('after-clear');
    await send(h, reported, 'prompt', { prompt: 'x' });
    expect(h.findSessionId).not.toHaveBeenCalled();

    h.findSessionId.mockResolvedValueOnce('thread-2').mockResolvedValueOnce('ses_3');
    await send(h, searched, 'prompt', { prompt: 'x' });
    expect(h.changes.at(-1)!.cards[searched]!.engineSessionId).toBe('thread-2');
    await type(h, opencode, 'go');
    await type(h, opencode, '\r');
    expect(h.findSessionId.mock.calls).toEqual([
      [expect.objectContaining({ id: searched, engine: 'codex' }), startedAt],
      [expect.objectContaining({ id: opencode, engine: 'opencode' }), startedAt],
    ]);
    expect(cardOf(h, searched).engineSessionId).toBe('thread-2');
    expect(cardOf(h, opencode).engineSessionId).toBe('ses_3');
    expect(h.store.read().cards[searched]!.engineSessionId).toBe('thread-2');

    await send(h, searched, 'prompt', { prompt: 'again' });
    expect(h.findSessionId).toHaveBeenCalledTimes(2);

    await send(h, unfound, 'prompt', { prompt: 'x' });
    await send(h, unfound, 'prompt', { prompt: 'y' });
    expect(h.findSessionId).toHaveBeenCalledTimes(3);
    expect(cardOf(h, unfound).engineSessionId).toBeNull();
  });

  it('stops a card with SIGTERM and frees its terminal slot', async () => {
    const h = setup();
    const id = await startCard(h);
    await send(h, id, 'prompt', { prompt: 'work' });
    const sessionId = cardOf(h, id).engineSessionId;
    h.changes.length = 0;

    await h.sessions.stop(id);

    expect(h.ptys[0]!.kills).toEqual(['SIGTERM']);
    expect(h.terminals.snapshot()).toEqual([]);
    expect(statusOf(h, id)).toBe('stopped');
    expect(h.store.read().cards[id]!.engineSessionId).toBe(sessionId);
    expect(h.changes.at(-1)!.cards[id]!.status).toBe('stopped');
  });

  it('stops the process before deleting the card', async () => {
    const h = setup();
    const id = await startCard(h);
    let cardAtKill: boolean | undefined;
    h.ptys[0]!.onKill = () => {
      cardAtKill = Object.hasOwn(h.store.read().cards, id);
    };

    await h.sessions.deleteCard(id);

    expect(h.ptys[0]!.kills).toEqual(['SIGTERM']);
    expect(cardAtKill).toBe(true);
    expect(h.store.read().cards[id]).toBeUndefined();
    expect(h.sessions.view().cards[id]).toBeUndefined();
    expect(h.sessions.view().columns.flatMap((column) => column.cardIds)).not.toContain(id);
    expect(h.terminals.snapshot()).toEqual([]);
    expect(h.changes.at(-1)!.cards[id]).toBeUndefined();
  });

  it('resumes a stopped card in a fresh terminal under the permission it was started with', async () => {
    const h = setup();
    h.settings.save('project', { permission: 'edits' });
    const id = await startCard(h);
    const sessionId = cardOf(h, id).engineSessionId;
    h.ptys[0]!.exit(0);
    h.sessions.exited(id, 0);
    expect(statusOf(h, id)).toBe('stopped');
    h.settings.save('project', { permission: 'all' });

    await h.sessions.resume(id, 90, 20);

    expect(h.ptys).toHaveLength(2);
    expect(h.ptys[1]).toMatchObject({
      file: '/fake/claude',
      args: ['--resume', sessionId, '--permission-mode', 'acceptEdits', '--settings', join(h.runDir, `board-${id}.settings.json`), '--mcp-config', join(h.runDir, `board-${id}.mcp.json`)],
      options: { cols: 90, rows: 20 },
    });
    expect(h.terminals.snapshot()).toMatchObject([{ id, kind: 'board', exited: false }]);
    expect(cardOf(h, id)).toMatchObject({ status: 'idle', permission: 'edits', engineSessionId: sessionId });
    expect(h.changes.at(-1)!.cards[id]!.status).toBe('idle');
  });

  it('starts the session even when linking the shared config fails', async () => {
    const h = setup();
    const account = addAccount(h, 'claude');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => error.mockRestore());
    vi.mocked(linkSharedConfig).mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    const id = await h.sessions.start(h.columnId, { engine: 'claude', accountId: account, model: null }, 80, 24);

    expect(h.ptys).toHaveLength(1);
    expect(statusOf(h, id)).toBe('idle');
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('keeps an id the card already holds, or another card holds, when a search answers', async () => {
    const h = setup();
    const [first, second, third] = [await startCard(h, 'codex'), await startCard(h, 'codex'), await startCard(h, 'codex')];
    await send(h, first, 'turn-end', { sessionId: 'thread-1' });

    h.findSessionId.mockResolvedValueOnce('thread-1');
    await send(h, second, 'prompt', { prompt: 'x' });
    expect(cardOf(h, second).engineSessionId).toBeNull();

    let answer!: (id: string) => void;
    h.findSessionId.mockReturnValueOnce(new Promise<string>((resolve) => (answer = resolve)));
    await send(h, third, 'prompt', { prompt: 'x' });
    await send(h, third, 'turn-end', { sessionId: 'thread-9' });
    answer('thread-2');
    await settle();
    expect(cardOf(h, third).engineSessionId).toBe('thread-9');
  });

  it('starts a Terminal card without an engine session, account or model, and stops it with SIGHUP', async () => {
    const h = setup();

    const id = await h.sessions.start(h.columnId, { engine: 'shell', accountId: addAccount(h, 'claude'), model: 'opus' }, 80, 24);

    expect(cardOf(h, id)).toMatchObject({ engine: 'shell', title: 'Terminal', accountId: null, model: null, engineSessionId: null, status: 'idle' });
    expect(h.ptys[0]).toMatchObject({ file: '/bin/sh', args: ['-l'] });
    expect(links()).toEqual([]);

    await h.sessions.stop(id);
    expect(h.ptys[0]!.kills).toEqual(['SIGHUP']);
  });

  it('waits four seconds of silence by default', async () => {
    const h = setup();
    const id = await startCard(h, 'opencode');

    await type(h, id, 'go');
    await type(h, id, '\r');
    h.sessions.output(id, 'tick');
    await vi.advanceTimersByTimeAsync(3999);
    expect(statusOf(h, id)).toBe('working');
    await vi.advanceTimersByTimeAsync(1);
    expect(statusOf(h, id)).toBe('unread');
  });

  it('ignores events for a card that is stopped, unknown or deleted', async () => {
    const h = setup();
    const stored = h.store.addCard(h.columnId, {
      title: 'Older', titleSource: 'default', engine: 'codex', accountId: null, model: null, permission: 'cli', engineSessionId: null,
    }).id;
    const exited = await startCard(h);
    h.sessions.exited(exited, 0);
    h.changes.length = 0;

    await send(h, stored, 'prompt', { prompt: 'Late', cwd: '/work/tree' });
    await send(h, exited, 'prompt', { prompt: 'Late' });
    await send(h, exited, 'start');
    await send(h, 'f'.repeat(16), 'prompt', { prompt: 'Nobody' });

    expect(cardOf(h, stored)).toMatchObject({ status: 'stopped', title: 'Older', workdir: null });
    expect(cardOf(h, exited)).toMatchObject({ status: 'stopped', title: 'claude' });
    expect(h.findSessionId).not.toHaveBeenCalled();
    expect(h.changes).toEqual([]);
  });

  it('stops notifying a listener that unsubscribed', async () => {
    const h = setup();
    const id = await startCard(h);
    const heard: BoardView[] = [];
    const unsubscribe = h.sessions.onChange((board) => heard.push(board));

    await send(h, id, 'prompt');
    expect(heard).toHaveLength(1);
    unsubscribe();
    await send(h, id, 'permission');
    expect(heard).toHaveLength(1);
  });

  it('runs a Resume that follows a Stop only once the process is gone', async () => {
    const h = setup();
    const id = await startCard(h);
    const sessionId = cardOf(h, id).engineSessionId;
    h.ptys[0]!.holdKill = true;

    const stop = h.sessions.stop(id);
    const resume = h.sessions.resume(id, 90, 20);
    await settle();
    expect(h.ptys).toHaveLength(1);

    h.ptys[0]!.exit(0);
    await Promise.all([stop, resume]);

    expect(h.ptys).toHaveLength(2);
    expect(h.ptys[1]!.args.slice(0, 2)).toEqual(['--resume', sessionId]);
    expect(statusOf(h, id)).toBe('idle');
    expect(h.terminals.snapshot()).toMatchObject([{ id, exited: false }]);
  });

  it('leaves no CLI running when a Resume races a Delete', async () => {
    const h = setup();
    const id = await startCard(h);
    h.ptys[0]!.exit(0);
    h.sessions.exited(id, 0);

    const [, deleted] = await Promise.allSettled([h.sessions.resume(id, 90, 20), h.sessions.deleteCard(id)]);

    expect(deleted.status).toBe('fulfilled');
    expect(h.store.read().cards[id]).toBeUndefined();
    expect(h.terminals.snapshot()).toEqual([]);
    expect(h.ptys.every((pty) => pty.exited)).toBe(true);
  });

  it('writes hook files only for claude and codex cards, the mcp file for claude alone, and removes them on delete and after a failed start', async () => {
    const h = setup();
    await startCard(h, 'opencode');
    await startCard(h, 'shell');
    expect(runFiles(h)).toEqual([]);

    const claude = await startCard(h, 'claude');
    const codex = await startCard(h, 'codex');
    const filesOf = (id: string) => [`board-${id}.hook.json`, `board-${id}.settings.json`];
    const claudeFiles = [`board-${claude}.hook.json`, `board-${claude}.mcp.json`, `board-${claude}.settings.json`];
    expect(runFiles(h)).toEqual([...claudeFiles, ...filesOf(codex)].sort());

    await h.sessions.deleteCard(claude);
    expect(runFiles(h)).toEqual(filesOf(codex));

    const failing = setup({ commands: { claude: COMMANDS.claude, shell: '/bin/sh' } });
    await expect(startCard(failing, 'codex')).rejects.toThrow('codex is not installed.');
    expect(runFiles(failing)).toEqual([]);
  });

  it('refuses to stop, resume or delete a card that does not exist', async () => {
    const h = setup();
    const missing = 'f'.repeat(16);

    await expect(h.sessions.stop(missing)).rejects.toThrow('That card no longer exists.');
    await expect(h.sessions.resume(missing, 80, 24)).rejects.toThrow('That card no longer exists.');
    await expect(h.sessions.deleteCard(missing)).rejects.toThrow('That card no longer exists.');
  });
  it('logs and goes on when the board cannot be read inside a PTY exit or the quiet timer', async () => {
    const h = setup({ quietMs: 50 });
    const claude = await startCard(h, 'claude');
    const opencode = await startCard(h, 'opencode');
    await type(h, opencode, 'go');
    await type(h, opencode, '\r');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => {
      errors.mockRestore();
    });
    const after: BoardView[] = [];
    h.sessions.onChange(() => {
      throw new Error('a client went away');
    });
    h.sessions.onChange((board) => after.push(board));
    const read = vi.spyOn(h.store, 'read').mockImplementation(() => {
      throw new Error('board.json is unreadable');
    });

    await vi.advanceTimersByTimeAsync(200);
    expect(() => h.sessions.exited(claude, 0)).not.toThrow();
    expect(errors.mock.calls.map(([line]) => String(line))).toEqual([
      'board: could not read the board: Error: board.json is unreadable',
      'board: could not read the board: Error: board.json is unreadable',
    ]);

    read.mockRestore();
    errors.mockClear();
    await startCard(h, 'shell');
    expect([statusOf(h, claude), statusOf(h, opencode)]).toEqual(['stopped', 'unread']);
    expect(after).toHaveLength(1);
    expect(errors.mock.calls.map(([line]) => String(line))).toEqual(['board: a board listener failed: Error: a client went away']);
  });

  it('offers Resume for a claude card only once its transcript is on disk, under the account it runs as', async () => {
    const h = setup();
    const systemDir = tempDir('ide-board-claude-config-');
    vi.stubEnv('CLAUDE_CONFIG_DIR', systemDir);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const account = addAccount(h, 'claude');
    const accountDir = h.accounts.claude.home(account).dir!;
    const system = await startCard(h, 'claude');
    const signed = await h.sessions.start(h.columnId, { engine: 'claude', accountId: account, model: null }, 100, 30);
    const codex = await startCard(h, 'codex');
    const shell = await startCard(h, 'shell');
    const writeTranscript = (configDir: string, cardId: string) => {
      const file = join(configDir, 'projects', realpathSync(h.root).replace(/[^A-Za-z0-9]/g, '-'), `${cardOf(h, cardId).engineSessionId}.jsonl`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{}\n');
    };
    const resumable = () => [system, signed, codex, shell].map((id) => cardOf(h, id).resumable);

    expect(resumable()).toEqual([false, false, false, false]);
    writeTranscript(systemDir, system);
    writeTranscript(systemDir, signed);
    expect(resumable()).toEqual([true, false, false, false]);
    writeTranscript(accountDir, signed);
    await send(h, codex, 'turn-end', { sessionId: 'thread-1' });
    expect(resumable()).toEqual([true, true, true, false]);
  });
  it("starts every card's CLI without the marks of the Claude Code session the core runs in, keeping the owner's CLAUDE_CODE settings", async () => {
    const markers = [
      'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_BRIDGE_SESSION_ID',
      'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID',
    ];
    for (const name of markers) vi.stubEnv(name, '1');
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const h = setup();

    for (const engine of ['claude', 'codex', 'opencode', 'shell'] as const) await startCard(h, engine);

    for (const pty of h.ptys) {
      expect(markers.filter((name) => name in pty.options.env), pty.file).toEqual([]);
    }
    expect(h.ptys.slice(0, 3).map((pty) => pty.options.env.CLAUDE_CODE_USE_BEDROCK)).toEqual(['1', '1', '1']);
  });

  it('restarts the CLI in the same card', async () => {
    const h = setup();
    const id = await startCard(h, 'claude');
    const first = cardOf(h, id).engineSessionId;
    await h.sessions.stop(id);
    expect(statusOf(h, id)).toBe('stopped');
    h.changes.length = 0;

    await h.sessions.restart(id, 90, 20);

    const fresh = cardOf(h, id).engineSessionId;
    expect(fresh).toMatch(UUID);
    expect(fresh).not.toBe(first);
    expect(h.store.read().cards[id]!.engineSessionId).toBe(fresh);
    expect(Object.keys(h.sessions.view().cards)).toEqual([id]);
    expect(h.sessions.view().columns.find((column) => column.id === h.columnId)!.cardIds).toEqual([id]);
    expect(h.ptys).toHaveLength(2);
    expect(h.ptys[1]).toMatchObject({
      file: '/fake/claude',
      args: ['--session-id', fresh, '--settings', join(h.runDir, `board-${id}.settings.json`), '--mcp-config', join(h.runDir, `board-${id}.mcp.json`)],
      options: { cols: 90, rows: 20 },
    });
    expect(h.terminals.snapshot()).toMatchObject([{ id, kind: 'board', exited: false }]);
    expect(cardOf(h, id)).toMatchObject({ status: 'idle', failure: null });
    expect(h.changes.at(-1)!.cards[id]!.status).toBe('idle');

    await expect(h.sessions.restart(id, 90, 20)).rejects.toThrow('This session is already running.');
    expect(h.ptys).toHaveLength(2);

    const shell = await startCard(h, 'shell');
    await h.sessions.stop(shell);
    await h.sessions.restart(shell, 80, 24);
    expect(h.ptys).toHaveLength(4);
    expect(h.ptys[3]).toMatchObject({ file: '/bin/sh', args: ['-l'] });
    expect(cardOf(h, shell)).toMatchObject({ status: 'idle', engineSessionId: null });
  });

  it('a start listener sees the session id a restart gave the card', async () => {
    const h = setup();
    const id = await startCard(h, 'claude');
    const first = cardOf(h, id).engineSessionId;
    await h.sessions.stop(id);
    const seen: (string | null)[][] = [];
    h.sessions.onSignal((cardId, event) => {
      if (event.signal === 'start') seen.push([h.store.read().cards[cardId]!.engineSessionId, h.sessions.view().cards[cardId]!.engineSessionId]);
    });

    await h.sessions.restart(id, 90, 20);

    const fresh = cardOf(h, id).engineSessionId;
    expect(fresh).not.toBe(first);
    expect(seen).toEqual([[fresh, fresh]]);
  });

  describe('reload', () => {
    // CLAUDE_CONFIG_DIR is the owner's: an empty one has no transcript, and a card's conversation is written into it.
    function claudeConfigDir(): string {
      const dir = tempDir('ide-board-claude-config-');
      vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      return dir;
    }
    function writeTranscript(h: Harness, configDir: string, cardId: string): void {
      const file = join(configDir, 'projects', realpathSync(h.root).replace(/[^A-Za-z0-9]/g, '-'), `${cardOf(h, cardId).engineSessionId}.jsonl`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{"type":"user"}\n');
    }
    const startsOf = (h: Harness): [string, boolean | undefined][] => {
      const starts: [string, boolean | undefined][] = [];
      h.sessions.onSignal((cardId, event) => {
        if (event.signal === 'start') starts.push([cardId, event.resumed]);
      });
      return starts;
    };

    it("reload stops a running agent's process and resumes the same conversation in the same card", async () => {
      const h = setup();
      h.settings.save('project', { permission: 'edits' });
      const configDir = claudeConfigDir();
      const id = await startCard(h, 'claude');
      await send(h, id, 'prompt', { prompt: 'work' });
      const sessionId = cardOf(h, id).engineSessionId!;
      writeTranscript(h, configDir, id);
      h.settings.save('project', { permission: 'all' });
      const starts = startsOf(h);
      h.ptys[0]!.holdKill = true;
      h.changes.length = 0;

      const reload = h.sessions.reload(id, 90, 20);
      await settle();
      expect(h.ptys[0]!.kills).toEqual(['SIGTERM']);
      expect(h.ptys).toHaveLength(1);
      h.ptys[0]!.exit(0);
      await reload;

      expect(h.ptys).toHaveLength(2);
      expect(h.ptys[1]).toMatchObject({
        file: '/fake/claude',
        args: ['--resume', sessionId, '--permission-mode', 'acceptEdits', '--settings', join(h.runDir, `board-${id}.settings.json`), '--mcp-config', join(h.runDir, `board-${id}.mcp.json`)],
        options: { cols: 90, rows: 20 },
      });
      expect(h.terminals.snapshot()).toMatchObject([{ id, kind: 'board', exited: false }]);
      expect(cardOf(h, id)).toMatchObject({ status: 'idle', failure: null, permission: 'edits', engineSessionId: sessionId });
      expect(h.store.read().cards[id]!.engineSessionId).toBe(sessionId);
      expect(Object.keys(h.sessions.view().cards)).toEqual([id]);
      expect(starts).toEqual([[id, true]]);
      expect(h.changes.map((board) => board.cards[id]!.status)).toEqual(['idle']);

      await h.sessions.stop(id);
      await h.sessions.reload(id, 80, 24);

      expect(h.ptys).toHaveLength(3);
      expect(h.ptys[2]!.args.slice(0, 2)).toEqual(['--resume', sessionId]);
      expect(h.ptys[2]!.kills).toEqual([]);
      expect(statusOf(h, id)).toBe('idle');
    });

    it('reload starts a fresh process for a shell card and for a claude card with no transcript yet, and keeps the card', async () => {
      const h = setup();
      claudeConfigDir();
      const account = addAccount(h, 'claude');
      const accountDir = h.accounts.claude.homeDir(account)!;
      const id = await h.sessions.start(h.columnId, { engine: 'claude', accountId: account, model: 'opus' }, 100, 30);
      h.store.updateCard(id, { title: 'Fix login', titleSource: 'owner', color: 'teal' });
      const first = cardOf(h, id).engineSessionId;
      const starts = startsOf(h);

      await h.sessions.reload(id, 90, 20);

      expect(starts).toEqual([[id, false]]);
      expect(h.ptys[0]!.kills).toEqual(['SIGTERM']);
      expect(h.ptys).toHaveLength(2);
      const [flag, fresh] = h.ptys[1]!.args;
      expect([flag, fresh]).toEqual(['--session-id', expect.stringMatching(UUID)]);
      expect(fresh).not.toBe(first);
      expect(h.ptys[1]).toMatchObject({ file: '/fake/claude', options: { cols: 90, rows: 20, env: { CLAUDE_CONFIG_DIR: accountDir } } });
      expect(h.store.read().cards[id]!.engineSessionId).toBe(fresh);
      expect(cardOf(h, id)).toMatchObject({
        status: 'idle', failure: null, title: 'Fix login', titleSource: 'owner', color: 'teal', accountId: account, model: 'opus', engineSessionId: fresh,
      });
      expect(Object.keys(h.sessions.view().cards)).toEqual([id]);
      expect(h.sessions.view().columns.find((column) => column.id === h.columnId)!.cardIds).toEqual([id]);

      const shell = await startCard(h, 'shell');
      starts.length = 0;
      await h.sessions.reload(shell, 80, 24);

      expect(starts).toEqual([[shell, false]]);
      expect(h.ptys[2]!.kills).toEqual(['SIGHUP']);
      expect(h.ptys).toHaveLength(4);
      expect(h.ptys[3]).toMatchObject({ file: '/bin/sh', args: ['-l'], options: { cols: 80, rows: 24 } });
      expect(cardOf(h, shell)).toMatchObject({ status: 'idle', engineSessionId: null });
      expect(h.terminals.snapshot().map((terminal) => terminal.id)).toEqual([id, shell]);

      // Only claude is given a session id up front; a codex card that has none yet starts without one.
      const codex = await startCard(h, 'codex');
      await h.sessions.reload(codex, 80, 24);
      expect(h.ptys.at(-1)!.args).not.toContain('resume');
      expect(cardOf(h, codex)).toMatchObject({ status: 'idle', engineSessionId: null });
    });

    it('a reload queued behind a delete fails with the card gone and a reload after a stop starts it', async () => {
      const h = setup();
      const deleted = await startCard(h, 'claude');
      h.ptys[0]!.holdKill = true;

      const deletion = h.sessions.deleteCard(deleted);
      const refused = h.sessions.reload(deleted, 90, 20).then(() => null, (error: unknown) => error);
      await settle();
      expect(h.ptys).toHaveLength(1);
      h.ptys[0]!.exit(0);
      await deletion;

      expect(await refused).toMatchObject({ message: 'That card no longer exists.' });
      expect(h.ptys).toHaveLength(1);
      expect(h.terminals.snapshot()).toEqual([]);
      expect(h.store.read().cards[deleted]).toBeUndefined();

      const stopped = await startCard(h, 'shell');
      h.ptys[1]!.holdKill = true;
      const stop = h.sessions.stop(stopped);
      const reload = h.sessions.reload(stopped, 80, 24);
      await settle();
      expect(h.ptys).toHaveLength(2);
      h.ptys[1]!.exit(0);
      await Promise.all([stop, reload]);

      expect(h.ptys).toHaveLength(3);
      expect(h.ptys[1]!.kills).toEqual(['SIGHUP']);
      expect(h.ptys[2]).toMatchObject({ file: '/bin/sh', args: ['-l'], options: { cols: 80, rows: 24 } });
      expect(statusOf(h, stopped)).toBe('idle');
      expect(h.terminals.snapshot().map((terminal) => terminal.id)).toEqual([stopped]);

      // Two reloads of one card run one after the other: the second stops the process the first started.
      const twice = await startCard(h, 'shell');
      h.ptys[3]!.holdKill = true;
      const first = h.sessions.reload(twice, 80, 24);
      const second = h.sessions.reload(twice, 80, 24);
      await settle();
      expect(h.ptys).toHaveLength(4);
      h.ptys[3]!.exit(0);
      await Promise.all([first, second]);

      expect(h.ptys).toHaveLength(6);
      expect(h.ptys.map((pty) => pty.exited)).toEqual([true, true, false, true, true, false]);
      expect(h.terminals.snapshot().map((terminal) => terminal.id)).toEqual([stopped, twice]);
    });

    it('a reload whose launch fails leaves the card stopped and resumable and reports the failure', async () => {
      const commands: CardCommands = { ...COMMANDS };
      const h = setup({ commands });
      claudeConfigDir();
      const codex = await startCard(h, 'codex');
      await send(h, codex, 'turn-end', { sessionId: 'thread-1' });
      const claude = await startCard(h, 'claude');
      const first = cardOf(h, claude).engineSessionId;
      delete commands.codex;
      const open = vi.spyOn(h.terminals, 'open');
      h.changes.length = 0;

      await expect(h.sessions.reload(codex, 90, 20)).rejects.toThrow('codex is not installed.');
      open.mockImplementationOnce(() => {
        throw new Error('spawn failed');
      });
      await expect(h.sessions.reload(claude, 90, 20)).rejects.toThrow('spawn failed');

      expect(h.ptys).toHaveLength(2);
      expect(h.ptys.map((pty) => pty.exited)).toEqual([true, true]);
      expect(h.terminals.snapshot()).toEqual([]);
      expect(h.store.read().cards[codex]!.engineSessionId).toBe('thread-1');
      expect(cardOf(h, codex)).toMatchObject({ status: 'stopped', engineSessionId: 'thread-1', resumable: true });
      expect(h.store.read().cards[claude]!.engineSessionId).toBe(first);
      expect(cardOf(h, claude)).toMatchObject({ status: 'stopped', engineSessionId: first });
      expect(h.changes.at(-1)!.cards[codex]!.status).toBe('stopped');
      expect(h.changes.at(-1)!.cards[claude]!.status).toBe('stopped');

      commands.codex = COMMANDS.codex;
      await h.sessions.resume(codex, 90, 20);
      expect(h.ptys[2]!.args.slice(0, 2)).toEqual(['resume', 'thread-1']);
    });
  });

  it('a launch that dies at once is failed', async () => {
    const h = setup();
    const id = await startCard(h, 'codex');
    h.changes.length = 0;

    h.sessions.output(id, "Usage: codex [OPTIONS]\r\n\x1b[31merror: invalid value 'untrusted'\x1b[0m\r\n\r\n");
    h.ptys[0]!.exit(2);
    h.sessions.exited(id, 2);

    const failure = "error: invalid value 'untrusted'";
    expect(cardOf(h, id)).toMatchObject({ status: 'failed', failure });
    expect(h.changes.at(-1)!.cards[id]).toMatchObject({ status: 'failed', failure });
    await send(h, id, 'prompt', { prompt: 'Late' });
    expect(cardOf(h, id)).toMatchObject({ status: 'failed', title: 'codex' });

    const wide = await startCard(h, 'codex');
    h.sessions.output(wide, `${'x'.repeat(500)}\r\n`);
    h.sessions.exited(wide, 1);
    expect(cardOf(h, wide).status).toBe('failed');
    expect(cardOf(h, wide).failure!.length).toBeGreaterThan(100);
    expect(cardOf(h, wide).failure!.length).toBeLessThanOrEqual(200);

    // A clean exit, a kill by signal and a crash long after launch are a stopped card, not a failed launch.
    for (const [code, afterMs] of [[0, 0], [null, 0], [1, 6000]] as const) {
      const other = await startCard(h, 'codex');
      await vi.advanceTimersByTimeAsync(afterMs);
      h.sessions.exited(other, code);
      expect(cardOf(h, other), `exit ${code} after ${afterMs} ms`).toMatchObject({ status: 'stopped', failure: null });
    }
  });

  it('a failed card can start again', async () => {
    const h = setup();
    const id = await startCard(h, 'claude');
    h.sessions.output(id, "error: unknown option '--session-id'\r\n");
    h.ptys[0]!.exit(2);
    h.sessions.exited(id, 2);
    expect(cardOf(h, id)).toMatchObject({ status: 'failed', failure: "error: unknown option '--session-id'" });

    await h.sessions.restart(id, 90, 20);

    expect(h.ptys).toHaveLength(2);
    expect(cardOf(h, id)).toMatchObject({ status: 'idle', failure: null });
    expect(h.changes.at(-1)!.cards[id]).toMatchObject({ status: 'idle', failure: null });
    expect(h.terminals.snapshot()).toMatchObject([{ id, exited: false }]);
  });

  it('asks you at a startup question', async () => {
    const h = setup();
    const asking = await startCard(h, 'claude');
    const calm = await startCard(h, 'claude');

    h.sessions.output(asking, 'Do you ');
    h.sessions.output(asking, 'trust this folder?');
    h.sessions.output(calm, '\x1b[?2004h\x1b[?25l? for shortcuts');
    await vi.advanceTimersByTimeAsync(1999);
    expect([statusOf(h, asking), statusOf(h, calm)]).toEqual(['idle', 'idle']);
    await vi.advanceTimersByTimeAsync(1);
    expect([statusOf(h, asking), statusOf(h, calm)]).toEqual(['needs-you', 'idle']);

    await send(h, asking, 'prompt', { prompt: 'Fix the login bug' });
    expect(statusOf(h, asking)).toBe('working');
  });

  it('goes back to idle when the owner answers a startup question', async () => {
    const h = setup();
    const trust = await startCard(h, 'claude');
    const login = await startCard(h, 'codex');
    const both = () => [statusOf(h, trust), statusOf(h, login)];
    h.sessions.output(trust, 'Yes, I trust this folder');
    h.sessions.output(login, 'Sign in');
    await vi.advanceTimersByTimeAsync(2000);
    expect(both()).toEqual(['needs-you', 'needs-you']);

    await type(h, trust, '\x1b');
    await type(h, login, '\r');
    expect(both()).toEqual(['idle', 'idle']);

    // The answered screen is forgotten: what is drawn next decides, and an Enter later is the first prompt.
    h.sessions.output(trust, 'Welcome back');
    await vi.advanceTimersByTimeAsync(5000);
    expect(both()).toEqual(['idle', 'idle']);
    h.sessions.output(trust, 'Not logged in · Run /login');
    expect(statusOf(h, trust)).toBe('needs-you');
    await type(h, login, 'go');
    await type(h, login, '\r');
    expect(statusOf(h, login)).toBe('working');
  });

  it('counts a quick non-zero exit after the owner typed something as a stop, not a failure', async () => {
    const h = setup();
    const keys = {
      Enter: '\r', Esc: '\x1b', 'Ctrl-C': '\x03', 'Ctrl-D': '\x04', 'a letter': 'y', 'a digit': '1',
      'a cursor report': '\x1b[?1;2c', 'a colour report': '\x1b]11;rgb:1e1e/1e1e/1e1e\x07', 'a version report': '\x1bP>|xterm.js(5.5.0)\x1b\\', 'no key': null,
    };
    const statuses: Record<string, CardStatus> = {};

    for (const [name, data] of Object.entries(keys)) {
      const id = await startCard(h, 'claude');
      if (data !== null) await type(h, id, data);
      h.sessions.exited(id, 1);
      statuses[name] = statusOf(h, id);
    }

    expect(statuses).toEqual({
      Enter: 'stopped', Esc: 'stopped', 'Ctrl-C': 'stopped', 'Ctrl-D': 'stopped', 'a letter': 'stopped', 'a digit': 'stopped',
      'a cursor report': 'failed', 'a colour report': 'failed', 'a version report': 'failed', 'no key': 'failed',
    });
  });

  it('explains a failed launch by its error line, not the hint printed after it', async () => {
    const h = setup();
    const codex = await startCard(h, 'codex');
    const opencode = await startCard(h, 'opencode');
    const silent = await startCard(h, 'codex');

    h.sessions.output(codex, "error: invalid value 'untrusted' for '--ask-for-approval <APPROVAL_POLICY>'\r\n\r\nFor more information, try '--help'.\r\n");
    h.sessions.exited(codex, 2);
    h.sessions.output(opencode, 'Error: Session not found: ses_nope\r\n  at resume (cli.js:1)\r\n');
    h.sessions.exited(opencode, 1);
    h.sessions.exited(silent, 3);

    expect(cardOf(h, codex).failure).toBe("error: invalid value 'untrusted' for '--ask-for-approval <APPROVAL_POLICY>'");
    expect(cardOf(h, opencode).failure).toBe('Error: Session not found: ses_nope');
    expect(cardOf(h, silent).failure).toBe('Exited with code 3 right after launch.');
  });

  it('explains a node crash by its Error line, not the version line under the stack', async () => {
    const h = setup();
    const id = await startCard(h, 'claude');
    const crash = [
      'node:internal/modules/esm/resolve:873',
      '    throw new ERR_MODULE_NOT_FOUND(',
      '          ^',
      '',
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/private/tmp/t2/fake-claude-tui.mjs' imported from /private/tmp/t2/fake-claude.mjs",
      '    at finalizeResolution (node:internal/modules/esm/resolve:873:11)',
      '    at moduleResolve (node:internal/modules/esm/resolve:1466:10)',
      '    at defaultResolve (node:internal/modules/esm/resolve:1500:10)',
      '    at #cachedDefaultResolve (node:internal/modules/esm/loader:680:20)',
      '    at #resolve (node:internal/modules/esm/loader:714:38)',
      '    at ModuleLoader.resolve (node:internal/modules/esm/loader:693:25)',
      '    at ModuleLoader.getModuleJobForImport (node:internal/modules/esm/loader:303:38)',
      '    at #link (node:internal/modules/esm/module_job:208:49) {',
      "  code: 'ERR_MODULE_NOT_FOUND',",
      "  url: 'file:///private/tmp/t2/fake-claude-tui.mjs'",
      '}',
      '',
      'Node.js v24.12.0',
      '',
    ].join('\r\n');

    for (let at = 0; at < crash.length; at += 128) h.sessions.output(id, crash.slice(at, at + 128));
    h.sessions.exited(id, 1);

    expect(cardOf(h, id)).toMatchObject({
      status: 'failed',
      failure: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/private/tmp/t2/fake-claude-tui.mjs' imported from /private/tmp/t2/fake-claude.mjs",
    });
  });

  it('does not read a screen as a startup question once the first prompt is in', async () => {
    const h = setup();
    const id = await startCard(h, 'claude');
    await send(h, id, 'prompt', { prompt: 'Why does it say not logged in?' });
    await send(h, id, 'turn-end');
    h.sessions.seen(id);
    expect(statusOf(h, id)).toBe('idle');
    await vi.advanceTimersByTimeAsync(3000);

    h.sessions.output(id, 'Not logged in · Run /login');

    expect(statusOf(h, id)).toBe('idle');
  });

  it('ignores the signals only the core may send', async () => {
    const h = setup();
    const id = await startCard(h);

    await send(h, id, 'question');
    expect(statusOf(h, id)).toBe('idle');
    await send(h, id, 'prompt');
    await send(h, id, 'fail');

    expect(cardOf(h, id)).toMatchObject({ status: 'working', failure: null });
  });

  it('goes back to idle when the owner picks a numbered choice on a startup question', async () => {
    const h = setup();
    const id = await startCard(h, 'codex');
    h.sessions.output(id, '1. Run without daemon this time\r\n2. Restart the daemon');
    await vi.advanceTimersByTimeAsync(2000);
    expect(statusOf(h, id)).toBe('needs-you');

    await type(h, id, 'y');
    expect(statusOf(h, id)).toBe('needs-you');
    await type(h, id, '1');
    expect(statusOf(h, id)).toBe('idle');

    await type(h, id, '\r');
    expect(statusOf(h, id)).toBe('working');
  });

  it('reads cursor moves as the spaces they draw when it looks for a startup question', async () => {
    const h = setup();
    const drawn = await startCard(h, 'codex');
    const glued = await startCard(h, 'codex');

    h.sessions.output(drawn, '\x1b[3;3HSign\x1b[3;8Hin');
    h.sessions.output(glued, 'src/auth/LoginService.ts');
    await vi.advanceTimersByTimeAsync(2000);

    expect([statusOf(h, drawn), statusOf(h, glued)]).toEqual(['needs-you', 'idle']);
  });

  it('resumes a failed card', async () => {
    const h = setup();
    const id = await startCard(h, 'claude');
    const sessionId = cardOf(h, id).engineSessionId;
    h.sessions.output(id, "error: unknown option '--model'\r\n");
    h.ptys[0]!.exit(2);
    h.sessions.exited(id, 2);
    expect(statusOf(h, id)).toBe('failed');

    await h.sessions.resume(id, 90, 20);

    expect(h.ptys).toHaveLength(2);
    expect(h.ptys[1]!.args.slice(0, 2)).toEqual(['--resume', sessionId]);
    expect(cardOf(h, id)).toMatchObject({ status: 'idle', failure: null, engineSessionId: sessionId });
    expect(h.terminals.snapshot()).toMatchObject([{ id, exited: false }]);
  });

  it('keeps the conversation of a card whose restart cannot launch', async () => {
    const commands: CardCommands = { ...COMMANDS };
    const h = setup({ commands });
    const id = await startCard(h, 'codex');
    await send(h, id, 'turn-end', { sessionId: 'thread-1' });
    await h.sessions.stop(id);
    delete commands.codex;

    await expect(h.sessions.restart(id, 90, 20)).rejects.toThrow('codex is not installed.');

    expect(h.ptys).toHaveLength(1);
    expect(h.store.read().cards[id]!.engineSessionId).toBe('thread-1');
    expect(cardOf(h, id)).toMatchObject({ status: 'stopped', engineSessionId: 'thread-1', resumable: true });
    commands.codex = COMMANDS.codex;
    await h.sessions.resume(id, 90, 20);
    expect(h.ptys[1]!.args.slice(0, 2)).toEqual(['resume', 'thread-1']);
  });

  it('reports a card whose CLI never connected', async () => {
    const h = setup({ quietMs: 50 });
    const silent = await startCard(h, 'claude');
    const joined = await startCard(h, 'claude');
    const quiet = await startCard(h, 'opencode');
    const heard: [string, string, boolean | null][] = [];
    h.sessions.onSignal((cardId, event) => {
      if (event.signal === 'turn-end') heard.push([cardId, event.signal, h.sessions.mcpConnected(cardId)]);
    });

    h.sessions.connected(joined);
    expect([silent, joined, 'f'.repeat(16)].map((id) => h.sessions.mcpConnected(id))).toEqual([null, true, null]);
    await send(h, silent, 'turn-end');
    await send(h, joined, 'turn-end');
    await type(h, quiet, 'fix it');
    await type(h, quiet, '\r');
    h.sessions.output(quiet, 'tick');
    await vi.advanceTimersByTimeAsync(200);

    expect(heard).toEqual([[silent, 'turn-end', false], [joined, 'turn-end', true], [quiet, 'turn-end', false]]);
    expect([silent, joined, quiet].map((id) => cardOf(h, id).control.mcpConnected)).toEqual([false, true, false]);
    h.ptys[1]!.exit(0);
    h.sessions.exited(joined, 0);
    expect(h.sessions.mcpConnected(joined)).toBeNull();
  });

  it('an opencode quiet period is a turn end for listeners', async () => {
    const h = setup({ quietMs: 50 });
    const heard: [string, string][] = [];
    h.sessions.onSignal((cardId, event) => {
      if (event.signal === 'turn-end') heard.push([cardId, event.signal]);
    });
    const working = await startCard(h, 'opencode');
    const idle = await startCard(h, 'opencode');
    await type(h, working, 'fix it');
    await type(h, working, '\r');

    h.sessions.output(working, 'tick');
    h.sessions.output(idle, 'tick');
    await vi.advanceTimersByTimeAsync(40);
    expect(heard).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);

    expect(statusOf(h, working)).toBe('unread');
    expect(heard).toEqual([[working, 'turn-end']]);
  });

  it('lets listeners hear a card start, every event it receives, its exit and its failure', async () => {
    const h = setup();
    const heard: [string, string][] = [];
    const unsubscribe = h.sessions.onSignal((cardId, event) => heard.push([cardId, event.signal]));

    const finished = await startCard(h, 'claude');
    await send(h, finished, 'prompt', { prompt: 'Fix it' });
    await send(h, finished, 'permission');
    h.sessions.exited(finished, 0);
    const failed = await startCard(h, 'codex');
    h.sessions.output(failed, 'error: boom\r\n');
    h.sessions.exited(failed, 2);
    const stopped = await startCard(h, 'claude');
    await h.sessions.stop(stopped);

    expect(heard).toEqual([
      [finished, 'start'], [finished, 'prompt'], [finished, 'permission'], [finished, 'exit'], [failed, 'start'], [failed, 'fail'], [stopped, 'start'], [stopped, 'exit'],
    ]);
    unsubscribe();
    await startCard(h, 'claude');
    expect(heard).toHaveLength(8);
  });

  it('lets a card in by its own token, and drops the token when the process goes', async () => {
    const dropped: string[] = [];
    const h = setup({ onTokenDropped: (cardId) => dropped.push(cardId) });
    const claude = await startCard(h, 'claude');
    const codex = await startCard(h, 'codex');
    const opencode = await startCard(h, 'opencode');
    await startCard(h, 'shell');
    const claudeToken = (): string => {
      const config = JSON.parse(readFileSync(join(h.runDir, `board-${claude}.mcp.json`), 'utf8')) as { mcpServers: { coderay: { url: string; headers: { Authorization: string } } } };
      expect(config.mcpServers.coderay.url).toBe(MCP_URL);
      return config.mcpServers.coderay.headers.Authorization.replace('Bearer ', '');
    };
    const opencodeConfig = JSON.parse(h.ptys[2]!.options.env.OPENCODE_CONFIG_CONTENT ?? 'null') as { mcp: { coderay: { url: string; headers: { Authorization: string } } } };
    const tokens = [claudeToken(), h.ptys[1]!.options.env.CODERAY_MCP_TOKEN!, opencodeConfig.mcp.coderay.headers.Authorization.replace('Bearer ', '')];

    for (const token of tokens) expect(token).toMatch(CARD_TOKEN);
    expect(new Set(tokens).size).toBe(3);
    expect(h.ptys[1]!.args).toContain(`mcp_servers.coderay.url="${MCP_URL}?readOnlyHints=1"`);
    expect(opencodeConfig.mcp.coderay.url).toBe(MCP_URL);
    expect(h.ptys[3]!.options.env.CODERAY_MCP_TOKEN).toBeUndefined();
    expect(tokens.map((token) => h.sessions.cardOfToken(token))).toEqual([claude, codex, opencode]);
    const flipped = `${tokens[0]!.slice(0, -1)}${tokens[0]!.endsWith('A') ? 'B' : 'A'}`;
    expect(['', 'nope', tokens[0]!.slice(0, -1), `${tokens[0]}x`, flipped].map((token) => h.sessions.cardOfToken(token))).toEqual([null, null, null, null, null]);

    await h.sessions.stop(claude);
    expect(h.sessions.cardOfToken(tokens[0]!)).toBeNull();
    h.ptys[1]!.exit(0);
    h.sessions.exited(codex, 0);
    expect(h.sessions.cardOfToken(tokens[1]!)).toBeNull();
    await h.sessions.deleteCard(opencode);
    expect(h.sessions.cardOfToken(tokens[2]!)).toBeNull();
    expect(dropped).toEqual(expect.arrayContaining([claude, codex, opencode]));

    await h.sessions.restart(claude, 90, 20);
    const fresh = claudeToken();
    expect(fresh).toMatch(CARD_TOKEN);
    expect([fresh === tokens[0], h.sessions.cardOfToken(fresh), h.sessions.cardOfToken(tokens[0]!)]).toEqual([false, claude, null]);
  });

  it('a cd into a subfolder keeps the root as workdir', async () => {
    const root = await makeRepo({ 'packages/core/a.ts': 'a' });
    const sub = join(root, 'packages', 'core');
    const h = setup({ root });
    h.branchOf.mockImplementation(async (cwd) => (cwd === root ? 'main' : null));
    const id = await startCard(h);

    await send(h, id, 'tool-done', { cwd: sub });
    await vi.waitFor(() => expect(cardOf(h, id).workTop).toBe(root), { timeout: 5000 });

    expect(h.store.read().cards[id]!.workTop).toBe(root);
    expect(cardOf(h, id).workdir).toEqual({ path: root, branch: 'main' });
    expect(h.branchOf).toHaveBeenCalledWith(root);
    expect(h.branchOf).not.toHaveBeenCalledWith(sub);
  });

  it('a cwd in another repo is ignored', async () => {
    const root = await makeRepo({ 'a.ts': 'a', 'sub/b.ts': 'b' });
    const tree = tempDir('ide-board-tree-');
    sh(root, 'worktree', 'add', '--detach', tree);
    const away = await makeRepo({ 'c.ts': 'c' });
    const h = setup({ root });
    const id = await startCard(h);

    await send(h, id, 'tool-done', { cwd: tree });
    await vi.waitFor(() => expect(cardOf(h, id).workTop).toBe(tree), { timeout: 5000 });
    h.changes.length = 0;
    await send(h, id, 'tool-done', { cwd: away });
    await send(h, id, 'tool-done', { cwd: join(root, 'sub') });
    await vi.waitFor(() => expect(cardOf(h, id).workTop).toBe(root), { timeout: 5000 });

    expect(h.changes.map((board) => board.cards[id]!.workTop)).toEqual([root]);
    expect(h.store.read().cards[id]!.workTop).toBe(root);
    expect(h.branchOf).not.toHaveBeenCalledWith(away);
  });

  describe('typeMessage', () => {
    const startedCard = async (h: Harness, engine: CardEngine = 'claude'): Promise<string> => {
      const id = await startCard(h, engine);
      await vi.advanceTimersByTimeAsync(2_000);
      return id;
    };
    const PASTE = (text: string): string => `\x1b[200~${text}\x1b[201~`;
    const written = (pty: FakePty): string => pty.writes.join('');
    const thrown = (run: () => void): unknown => {
      try {
        run();
      } catch (error) {
        return error;
      }
      return undefined;
    };

    it('pastes then submits', async () => {
      const h = setup();
      const codex = await startedCard(h, 'codex');
      const claude = await startedCard(h, 'claude');
      const byHand = await startedCard(h, 'codex');
      const [codexPty, claudePty] = h.ptys;
      const prompts: [string, boolean | undefined][] = [];
      h.sessions.onSignal((cardId, event) => {
        if (event.signal === 'prompt') prompts.push([cardId, event.typed]);
      });
      const text = 'Plan approved. Go ahead.';

      h.sessions.typeMessage(codex, text);
      h.sessions.typeMessage(claude, text);
      expect(written(codexPty!)).toBe(PASTE(text));
      expect(written(claudePty!)).toBe(PASTE(text));
      await vi.advanceTimersByTimeAsync(29);
      expect(written(codexPty!)).toBe(PASTE(text));
      await vi.advanceTimersByTimeAsync(1);
      expect(written(codexPty!)).toBe(`${PASTE(text)}\r`);
      expect(written(claudePty!)).toBe(`${PASTE(text)}\r`);

      expect(prompts).toEqual([[codex, true]]);
      await type(h, byHand, 'go');
      await type(h, byHand, '\r');
      expect(prompts).toEqual([[codex, true], [byHand, false]]);
    });

    it('strips controls and refuses over the limit with the one too-long copy (M3)', async () => {
      const h = setup();
      const id = await startedCard(h, 'claude');
      const pty = h.ptys[0]!;

      h.sessions.typeMessage(id, 'a\x1b[201~b\x07c\r\nd\te\x00\x7f\x85\x9b');
      await vi.advanceTimersByTimeAsync(30);
      const cleaned = `${PASTE('a[201~bc\nd\te')}\r`;
      expect(written(pty)).toBe(cleaned);

      h.sessions.typeMessage(id, `${'a'.repeat(MAX_TYPED)}\x07\x07`);
      const error = thrown(() => h.sessions.typeMessage(id, 'a'.repeat(MAX_TYPED + 1)));
      await vi.advanceTimersByTimeAsync(100);

      expect(error).toBeInstanceOf(BoardError);
      expect((error as Error).message).toBe('Your notes are too long to type: 8001 of 8000 characters.');
      expect(written(pty)).toBe(`${cleaned}${PASTE('a'.repeat(MAX_TYPED))}\r`);
    });

    it('refuses a card that is not running', async () => {
      const h = setup();
      const stopped = await startedCard(h, 'claude');
      const pty = h.ptys[0]!;
      h.sessions.exited(stopped, 0);
      const stored = h.store.addCard(h.columnId, {
        title: 'Older', titleSource: 'default', engine: 'codex', accountId: null, model: null, permission: 'cli', engineSessionId: null,
      }).id;
      const before = pty.writes.length;

      for (const id of [stopped, stored, 'f'.repeat(16)]) {
        const error = thrown(() => h.sessions.typeMessage(id, 'Plan approved. Go ahead.'));
        expect(error).toBeInstanceOf(BoardError);
        expect((error as Error).message).toBe('That session is not running.');
      }
      await vi.advanceTimersByTimeAsync(100);

      expect(pty.writes).toHaveLength(before);
      expect(h.ptys).toHaveLength(1);
    });

    it('two answers sent together are pasted one after the other', async () => {
      const h = setup();
      const id = await startedCard(h, 'claude');
      const pty = h.ptys[0]!;

      h.sessions.typeMessage(id, 'first');
      h.sessions.typeMessage(id, 'second');
      expect(written(pty)).toBe(PASTE('first'));
      await vi.advanceTimersByTimeAsync(30);
      expect(written(pty)).toBe(`${PASTE('first')}\r`);
      await vi.advanceTimersByTimeAsync(30);
      expect(written(pty)).toBe(`${PASTE('first')}\r${PASTE('second')}`);
      await vi.advanceTimersByTimeAsync(30);
      expect(written(pty)).toBe(`${PASTE('first')}\r${PASTE('second')}\r`);
    });

    it('each typed message is matched by one hook prompt, whichever comes first', async () => {
      const h = setup();
      const id = await startedCard(h, 'claude');
      const typed: (boolean | undefined)[] = [];
      h.sessions.onSignal((_cardId, event) => {
        if (event.signal === 'prompt') typed.push(event.typed);
      });

      h.sessions.typeMessage(id, 'Why did you change src/a.ts? It was not in the approved plan.');
      h.sessions.typeMessage(id, 'Why did you change src/b.ts? It was not in the approved plan.');
      h.sessions.typeMessage(id, 'Plan approved,\twith  notes:\n1. src/a.ts: Keep it small');
      await vi.advanceTimersByTimeAsync(5_000);

      await send(h, id, 'prompt');
      await send(h, id, 'prompt', { prompt: 'Why did you change src/b.ts?' });
      await send(h, id, 'prompt', { prompt: 'Why did you change src/a.ts?' });
      await send(h, id, 'prompt', { prompt: 'Why did you change src/a.ts?' });
      await send(h, id, 'prompt', { prompt: 'Plan approved, with notes: 1. src/a.ts' });

      expect(typed).toEqual([false, true, true, false, true]);
    });

    it('refuses a shell card', async () => {
      const h = setup();
      const id = await startedCard(h, 'shell');
      const pty = h.ptys[0]!;
      const before = pty.writes.length;

      expect(thrown(() => h.sessions.typeMessage(id, 'Plan approved. Go ahead.'))).toBeInstanceOf(BoardError);
      await vi.advanceTimersByTimeAsync(100);

      expect(pty.writes).toHaveLength(before);
    });

    it('a claude hook prompt matching the typed text within 10 s is typed', async () => {
      const h = setup();
      const id = await startedCard(h, 'claude');
      const typed: (boolean | undefined)[] = [];
      h.sessions.onSignal((_cardId, event) => {
        if (event.signal === 'prompt') typed.push(event.typed);
      });

      h.sessions.typeMessage(id, 'Plan approved. Go ahead.');
      await vi.advanceTimersByTimeAsync(9_900);
      await send(h, id, 'prompt', { prompt: 'Plan approved.' });
      await send(h, id, 'prompt', { prompt: 'Something else' });
      expect(typed).toEqual([true, false]);

      h.sessions.typeMessage(id, 'Changes accepted.');
      await vi.advanceTimersByTimeAsync(10_100);
      await send(h, id, 'prompt', { prompt: 'Changes accepted.' });
      expect(typed).toEqual([true, false, false]);
    });
  });

  describe('switchAccount', () => {
    const named = (h: Harness, engine: EngineId, email: string): string => {
      const id = randomUUID();
      h.accounts[engine].add({ id, email, createdAt: 1 });
      return id;
    };
    const refusal = (run: Promise<void>): Promise<unknown> => run.then(() => null, (error: unknown) => error);

    // A claude card whose conversation is on disk, in its account's config dir (the owner's for System).
    async function conversation(h: Harness, accountId: string | null = null) {
      const systemDir = tempDir('ide-board-claude-config-');
      vi.stubEnv('CLAUDE_CONFIG_DIR', systemDir);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const id = accountId === null ? await startCard(h, 'claude') : await h.sessions.start(h.columnId, { engine: 'claude', accountId, model: null }, 100, 30);
      const sessionId = cardOf(h, id).engineSessionId!;
      const slug = realpathSync(h.root).replace(/[^A-Za-z0-9]/g, '-');
      const transcript = (configDir: string) => join(configDir, 'projects', slug, `${sessionId}.jsonl`);
      const home = accountId === null ? systemDir : h.accounts.claude.homeDir(accountId)!;
      mkdirSync(dirname(transcript(home)), { recursive: true });
      writeFileSync(transcript(home), '{"type":"user"}\n');
      return { id, sessionId, systemDir, transcript };
    }

    it('switches the account and resumes under it', async () => {
      const h = setup();
      const { id, sessionId, systemDir, transcript } = await conversation(h);
      const account = addAccount(h, 'claude');
      const accountDir = h.accounts.claude.homeDir(account)!;
      h.changes.length = 0;

      await h.sessions.switchAccount(id, account, 90, 20);

      expect(h.ptys[0]!.kills).toEqual(['SIGTERM']);
      expect(h.ptys).toHaveLength(2);
      expect(h.ptys[1]).toMatchObject({ file: '/fake/claude', options: { cols: 90, rows: 20, env: { CLAUDE_CONFIG_DIR: accountDir } } });
      expect(h.ptys[1]!.args.slice(0, 2)).toEqual(['--resume', sessionId]);
      expect(readFileSync(transcript(accountDir), 'utf8')).toBe('{"type":"user"}\n');
      expect(existsSync(transcript(systemDir))).toBe(true);
      expect(h.store.read().cards[id]).toMatchObject({ accountId: account, engineSessionId: sessionId });
      expect(cardOf(h, id)).toMatchObject({ status: 'idle', accountId: account, engineSessionId: sessionId });
      expect(h.terminals.snapshot()).toMatchObject([{ id, kind: 'board', exited: false }]);
      expect(h.changes.at(-1)!.cards[id]!.accountId).toBe(account);
    });

    it('falls back to the old account when carrying fails', async () => {
      const h = setup();
      const first = addAccount(h, 'claude');
      const second = named(h, 'claude', 'second@example.test');
      const { id, sessionId, transcript } = await conversation(h, first);
      // The second account already holds a copy that is not an earlier part of this one: a carry never overwrites it.
      const newer = transcript(h.accounts.claude.homeDir(second)!);
      mkdirSync(dirname(newer), { recursive: true });
      writeFileSync(newer, '{"type":"user"}\n{"type":"assistant","text":"a newer turn"}\n');

      const failure = await refusal(h.sessions.switchAccount(id, second, 90, 20));

      expect(failure).toBeInstanceOf(BoardError);
      expect((failure as Error).message).toBe('Could not carry the conversation to second@example.test: This account has a newer copy of the conversation.');
      expect(readFileSync(newer, 'utf8')).toBe('{"type":"user"}\n{"type":"assistant","text":"a newer turn"}\n');
      expect(h.ptys).toHaveLength(2);
      expect(h.ptys[0]!.exited).toBe(true);
      expect(h.ptys[1]!.exited).toBe(false);
      expect(h.ptys[1]!.options.env.CLAUDE_CONFIG_DIR).toBe(h.accounts.claude.homeDir(first));
      expect(h.ptys[1]!.args).toContain(sessionId);
      expect(h.store.read().cards[id]).toMatchObject({ accountId: first, engineSessionId: sessionId });
      expect(cardOf(h, id)).toMatchObject({ status: 'idle', accountId: first });
      expect(h.terminals.snapshot()).toMatchObject([{ id, exited: false }]);
    });

    it('restarts a claude card that was never prompted as a fresh session under the other account, carrying nothing', async () => {
      const h = setup();
      vi.stubEnv('CLAUDE_CONFIG_DIR', tempDir('ide-board-claude-config-'));
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const account = addAccount(h, 'claude');
      const accountDir = h.accounts.claude.homeDir(account)!;
      const id = await startCard(h, 'claude');
      const before = cardOf(h, id).engineSessionId!;

      await h.sessions.switchAccount(id, account, 90, 20);

      expect(h.ptys[0]!.kills).toEqual(['SIGTERM']);
      expect(h.ptys).toHaveLength(2);
      expect(h.ptys[1]).toMatchObject({ file: '/fake/claude', options: { cols: 90, rows: 20, env: { CLAUDE_CONFIG_DIR: accountDir } } });
      const [flag, fresh] = h.ptys[1]!.args;
      expect([flag, fresh]).toEqual(['--session-id', expect.stringMatching(UUID)]);
      expect(fresh).not.toBe(before);
      expect(h.ptys[1]!.args).not.toContain('--resume');
      expect(existsSync(join(accountDir, 'projects'))).toBe(false);
      expect(h.store.read().cards[id]).toMatchObject({ accountId: account, engineSessionId: fresh });
      expect(cardOf(h, id)).toMatchObject({ status: 'idle', accountId: account, engineSessionId: fresh });
      expect(h.terminals.snapshot()).toMatchObject([{ id, kind: 'board', exited: false }]);
    });

    it.each([['codex', 'resume'], ['opencode', '-s']] as const)(
      'restarts a %s-engine card with no session id under the other account, without %s',
      async (engine, resumeArg) => {
        const h = setup();
        const account = addAccount(h, engine);
        const accountDir = h.accounts[engine].homeDir(account)!;
        const id = await startCard(h, engine);
        expect(cardOf(h, id).engineSessionId).toBeNull();

        await h.sessions.switchAccount(id, account, 90, 20);

        expect(h.ptys[0]!.kills).toEqual(['SIGTERM']);
        expect(h.ptys).toHaveLength(2);
        expect(h.ptys[1]!.args).not.toContain(resumeArg);
        expect(links()).toEqual([[engine, accountDir]]);
        expect(h.store.read().cards[id]).toMatchObject({ accountId: account, engineSessionId: null });
        expect(cardOf(h, id)).toMatchObject({ status: 'idle', accountId: account });
        expect(h.terminals.snapshot()).toMatchObject([{ id, kind: 'board', exited: false }]);
      },
    );

    it('refuses a shell card', async () => {
      const h = setup();
      const account = addAccount(h, 'claude');
      const id = await startCard(h, 'shell');

      const failure = await refusal(h.sessions.switchAccount(id, account, 90, 20));

      expect(failure).toBeInstanceOf(BoardError);
      expect((failure as Error).message).toBe('Terminal cards have no account.');
      expect(h.ptys).toHaveLength(1);
      expect(h.ptys[0]!.kills).toEqual([]);
    });

    it('refuses an unknown account before touching the process', async () => {
      const h = setup();
      const id = await startCard(h, 'claude');

      const failure = await refusal(h.sessions.switchAccount(id, randomUUID(), 90, 20));

      expect(failure).toBeInstanceOf(BoardError);
      expect((failure as Error).message).toBe('That account no longer exists.');
      expect([h.ptys.length, h.ptys[0]!.kills, h.ptys[0]!.exited, statusOf(h, id)]).toEqual([1, [], false, 'idle']);
    });

    it("a switch to the card's current account leaves the running process alone", async () => {
      const h = setup();
      const { id } = await conversation(h);
      const starts: BoardEvent[] = [];
      h.sessions.onSignal((cardId, event) => {
        if (cardId === id && event.signal === 'start') starts.push(event);
      });

      await h.sessions.switchAccount(id, null, 90, 20);

      expect([h.ptys.length, h.ptys[0]!.kills, starts]).toEqual([1, [], []]);
      expect(statusOf(h, id)).toBe('idle');
    });

    it('two switches in a row do not deadlock', async () => {
      const h = setup();
      const { id, transcript } = await conversation(h);
      const first = addAccount(h, 'claude');
      const second = named(h, 'claude', 'second@example.test');
      const [firstDir, secondDir] = [h.accounts.claude.homeDir(first)!, h.accounts.claude.homeDir(second)!];
      h.ptys[0]!.holdKill = true;

      const one = h.sessions.switchAccount(id, first, 90, 20);
      const two = h.sessions.switchAccount(id, second, 90, 20);
      await settle();
      expect([h.ptys.length, h.ptys[0]!.kills]).toEqual([1, ['SIGTERM']]);

      h.ptys[0]!.exit(0);
      await Promise.all([one, two]);

      expect(h.ptys).toHaveLength(3);
      expect(h.ptys[1]!.exited).toBe(true);
      expect(h.ptys.slice(1).map((pty) => pty.options.env.CLAUDE_CONFIG_DIR)).toEqual([firstDir, secondDir]);
      expect([existsSync(transcript(firstDir)), existsSync(transcript(secondDir))]).toEqual([true, true]);
      expect(h.store.read().cards[id]!.accountId).toBe(second);
      expect(h.terminals.snapshot()).toMatchObject([{ id, exited: false }]);
    });

    it('is a resume of the same conversation: one resumed start and the same session id, so a pending plan and the spans stay', async () => {
      const h = setup();
      const { id, sessionId } = await conversation(h);
      const account = addAccount(h, 'claude');
      const starts: BoardEvent[] = [];
      h.sessions.onSignal((cardId, event) => {
        if (cardId === id && event.signal === 'start') starts.push(event);
      });

      await h.sessions.switchAccount(id, account, 90, 20);

      expect(starts).toMatchObject([{ cardId: id, signal: 'start', resumed: true }]);
      expect(h.store.read().cards[id]!.engineSessionId).toBe(sessionId);
    });
  });
});

describe("a codex card's chained notify", () => {
  const hookConfig = (h: Harness, id: string): Record<string, unknown> => JSON.parse(readFileSync(join(h.runDir, `board-${id}.hook.json`), 'utf8')) as Record<string, unknown>;
  const accountWith = (h: Harness, engine: EngineId, configToml: string): string => {
    const account = addAccount(h, engine);
    const dir = h.accounts[engine].homeDir(account)!;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.toml'), configToml);
    return account;
  };

  it("takes the owner's notify command from the account's config.toml", async () => {
    const h = setup();
    const account = accountWith(h, 'codex', 'notify = ["owner-cmd", "--flag"]\n');

    const id = await h.sessions.start(h.columnId, { engine: 'codex', accountId: account, model: null }, 100, 30);

    expect(hookConfig(h, id).chain).toEqual(['owner-cmd', '--flag']);
  });

  it('has none without a notify, and a claude card never has one', async () => {
    const h = setup();
    const plain = accountWith(h, 'codex', 'model = "gpt-6"\n');
    const withNotify = accountWith(h, 'claude', 'notify = ["owner-cmd"]\n');

    const codex = await h.sessions.start(h.columnId, { engine: 'codex', accountId: plain, model: null }, 100, 30);
    const claude = await h.sessions.start(h.columnId, { engine: 'claude', accountId: withNotify, model: null }, 100, 30);

    expect(hookConfig(h, codex)).not.toHaveProperty('chain');
    expect(hookConfig(h, claude)).not.toHaveProperty('chain');
  });
});

describe('BoardSessions QA findings', () => {
  it('a stopped card keeps its branch after a core restart', async () => {
    const h = setup();
    const worked = await startCard(h);
    const never = await startCard(h);
    h.store.updateCard(worked, { workTop: '/work/tree' });

    // A fresh core has nothing live: the card shows its stored top at once, and the branch once it has been read, with a change to say so.
    const fresh = h.open();
    const changes: BoardView[] = [];
    fresh.onChange((board) => changes.push(structuredClone(board)));
    expect([fresh.view().cards[worked]!.workdir, fresh.view().cards[never]!.workdir]).toEqual([{ path: '/work/tree', branch: null }, null]);
    await settle();
    expect(fresh.view().cards[worked]!.workdir).toEqual({ path: '/work/tree', branch: 'feat/tree' });
    expect(changes.map((board) => board.cards[worked]!.workdir?.branch)).toEqual(['feat/tree']);
    // Read once, however many times the board is viewed.
    expect(h.branchOf.mock.calls.filter(([cwd]) => cwd === '/work/tree')).toHaveLength(1);
  });

  it('names a terminal after its first command, and only once', async () => {
    const h = setup();
    const shell = await startCard(h, 'shell');
    const agent = await startCard(h, 'claude');

    await type(h, shell, 'ls -la\r');
    await type(h, agent, 'ls\r');
    expect(cardOf(h, shell)).toMatchObject({ title: 'Terminal · ls', titleSource: 'prompt' });
    expect(cardOf(h, agent).title).toBe('claude');
    await type(h, shell, 'pwd\r');
    expect(cardOf(h, shell).title).toBe('Terminal · ls');
  });

  it('a terminal the owner renamed keeps its name', async () => {
    const h = setup();
    const shell = await startCard(h, 'shell');

    h.store.updateCard(shell, { title: 'Release 2', titleSource: 'owner' });
    await type(h, shell, 'ls\r');
    expect(cardOf(h, shell)).toMatchObject({ title: 'Release 2', titleSource: 'owner' });
  });
});

describe('BoardSessions final review fixes', () => {
  it('I1 a button answer is refused, nothing typed, until the startup check has run, after a launch and after a Resume', async () => {
    const h = setup();
    const id = await startCard(h);
    const STARTING = 'The session is starting. Try again in a moment.';
    const attempt = (pty: FakePty): string | null => {
      const before = pty.writes.length;
      try {
        h.sessions.typeMessage(id, 'Plan approved. Go ahead.');
      } catch (error) {
        return error instanceof BoardError && pty.writes.length === before ? error.message : 'typed or other error';
      }
      return null;
    };

    expect(attempt(h.ptys[0]!)).toBe(STARTING);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(attempt(h.ptys[0]!)).toBe(STARTING);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt(h.ptys[0]!)).toBeNull();
    expect(h.ptys[0]!.writes.join('')).toContain('Plan approved. Go ahead.');

    h.ptys[0]!.exit(0);
    h.sessions.exited(id, 0);
    await h.sessions.resume(id, 90, 20);
    expect(attempt(h.ptys[1]!)).toBe(STARTING);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(attempt(h.ptys[1]!)).toBeNull();
  });

  it('M5 codex and opencode: an Enter answers a plan only when the input is a real prompt', async () => {
    const h = setup();
    const prompts: [string, boolean | undefined][] = [];
    h.sessions.onSignal((cardId, event) => {
      if (event.signal === 'prompt') prompts.push([cardId, event.typed]);
    });
    for (const engine of ['codex', 'opencode'] as const) {
      const id = await startCard(h, engine);
      await type(h, id, '\r');
      expect([engine, prompts.filter(([cardId]) => cardId === id)]).toEqual([engine, []]);
      await type(h, id, 'go on');
      await type(h, id, '\r');
      expect([engine, prompts.filter(([cardId]) => cardId === id)]).toEqual([engine, [[id, false]]]);
    }
  });
});
