import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { MAX_TYPED } from '@ide/protocol';
import type { CardEngine, CardPlanView, CardStatus, FileEdge, PlanAnswerInput } from '@ide/protocol';
import { BoardControl } from '../../src/board/board-control';
import { PROPOSE_REPLY } from '../../src/board/board-mcp';
import { BoardSessions } from '../../src/board/board-sessions';
import { BoardError, BoardStore } from '../../src/board/board-store';
import type { CardCommands } from '../../src/board/card-launch';
import { CardControlStore } from '../../src/board/card-control-store';
import type { BoardEvent, StatusSignal } from '../../src/board/card-status';
import { LaunchSettingsStore } from '../../src/board/launch-settings';
import { createRun, type GitRun } from '../../src/git/git-run';
import type { TerminalService } from '../../src/terminal/terminal-service';
import { isolateGit, makeRepo, put, sh } from '../git/fixture';
import { tempDir } from '../helpers';

isolateGit();

const MCP_URL = 'http://127.0.0.1:4321/board-mcp';
const COMMANDS: CardCommands = {
  claude: { command: '/fake/claude', args: [] },
  codex: { command: '/fake/codex', args: [] },
  opencode: { command: '/fake/opencode', args: [] },
  shell: '/bin/sh',
};

const WORKING = 'The agent is still working. Wait for it to finish, or answer in the terminal.';
const ASKING = 'The agent is asking something in the terminal. Answer it there first.';
const APPROVE: PlanAnswerInput = { kind: 'approve', notes: [] };

const FILES = {
  'src/a.ts': "import { b } from './b';\nexport const a = b;\n",
  'src/b.ts': 'export const b = 1;\n',
  'src/policy/policy.ts': 'export const policy = 1;\n',
};

const PLAN = {
  title: 'Move the policy check',
  summary: 'The check moves next to the other policy code.',
  parts: [
    { path: 'src/a.ts', role: 'calls the check', kind: 'change' },
    { path: 'src/b.ts', role: 'the helper it uses', kind: 'read' },
    { path: 'src/gate/policy.ts', role: 'the check today', kind: 'change' },
    { path: 'src/c.ts', role: 'the new home', kind: 'new' },
  ],
  links: [{ from: 'src/a.ts', to: 'src/b.ts' }],
};

const SMALL_PLAN = { ...PLAN, parts: [PLAN.parts[0]!, PLAN.parts[1]!] };

interface Harness {
  sessions: BoardSessions;
  control: BoardControl;
  store: CardControlStore;
  input: Mock<(id: string, data: string) => void>;
  index: { ready: boolean; files: Set<string>; edges: FileEdge[] };
  clock: { now: number };
  changes: string[];
  columnId: string;
  root: string;
}

async function setup(options: { root?: string; ready?: boolean; ids?: 'counted' | 'random'; git?: (cwd: string) => GitRun } = {}): Promise<Harness> {
  const root = options.root ?? (await makeRepo(FILES));
  const home = tempDir('ide-board-control-home-');
  const input = vi.fn<(id: string, data: string) => void>();
  const terminals = { open: vi.fn(), input, close: vi.fn(async () => {}) } as unknown as TerminalService;
  const board = new BoardStore({ path: join(home, 'board.json') });
  const store = new CardControlStore({ path: join(home, 'board-control.json') });
  const index = { ready: options.ready ?? true, files: new Set(Object.keys(FILES)), edges: [] as FileEdge[] };
  const clock = { now: 1_000 };
  let control!: BoardControl;
  const sessions = new BoardSessions({
    root, store: board, settings: new LaunchSettingsStore({ home, root }), terminals, accounts: {}, commands: COMMANDS, runDir: join(home, 'run'),
    hookTarget: { url: 'http://127.0.0.1:1/board-event', secret: 'secret' }, findSessionId: async () => null, branchOf: async () => 'main',
    mcpUrl: () => MCP_URL, control: (cardId) => control.control(cardId), pending: (cardId) => control.pending(cardId),
  });
  let sequence = 0;
  control = new BoardControl({
    root, store, sessions, indexed: () => index.files, edges: () => index.edges, indexReady: () => index.ready, now: () => clock.now,
    ...(options.git ? { git: options.git } : {}),
    ...(options.ids === 'random' ? {} : { newId: () => (sequence += 1).toString(16).padStart(16, '0') }),
  });
  const changes: string[] = [];
  control.onChange((cardId) => changes.push(cardId));
  return { sessions, control, store, input, index, clock, changes, columnId: board.read().columns[0]!.id, root };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(0);
}

async function startCard(h: Harness, engine: CardEngine = 'claude'): Promise<string> {
  const id = await h.sessions.start(h.columnId, { engine, accountId: null, model: null }, 100, 30);
  h.sessions.connected(id);
  return id;
}

async function send(h: Harness, cardId: string, signal: StatusSignal, extra: Partial<BoardEvent> = {}): Promise<void> {
  h.sessions.event({ cardId, signal, ...extra });
  await settle();
}

const statusOf = (h: Harness, id: string): CardStatus => h.sessions.view().cards[id]!.status;
const planOf = (h: Harness, id: string): CardPlanView => h.control.control(id).plan!;
const propose = (h: Harness, id: string, plan: object = PLAN): Promise<string> => h.control.toolsFor(id).propose(plan);
const answer = (h: Harness, id: string, plan: CardPlanView = planOf(h, id), input: PlanAnswerInput = APPROVE): void =>
  h.control.answerPlan(id, plan.id, plan.revision, input);

// What the owner's terminal received as pasted messages.
const PASTED = /^\x1b\[200~([\s\S]*)\x1b\[201~$/;
const typedTexts = (h: Harness): string[] => h.input.mock.calls.flatMap(([, data]) => PASTED.exec(data)?.[1] ?? []);

function thrown(run: () => void): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected a BoardError, nothing was thrown');
}

function refuses(run: () => void, message: string): void {
  const error = thrown(run);
  expect(error).toBeInstanceOf(BoardError);
  expect(error.message).toBe(message);
}

// A git that holds the named command until `release()`, so a test decides when a check ends.
function slowGit() {
  const state = { held: new Set<string>(), open: Promise.resolve(), reached: 0, release: () => {} };
  return {
    git: (cwd: string): GitRun => {
      const run = createRun(cwd);
      return async (args, options) => {
        if (state.held.has(args[0]!)) {
          state.reached += 1;
          await state.open;
        }
        return run(args, options);
      };
    },
    hold(command: string): void {
      state.held.add(command);
      state.open = new Promise<void>((resolve) => {
        state.release = resolve;
      });
    },
    release(): void {
      state.held.clear();
      state.release();
    },
    reached: (): number => state.reached,
  };
}

// A new conversation in the same card.
async function restart(h: Harness, id: string): Promise<void> {
  await h.sessions.stop(id);
  await h.sessions.restart(id, 100, 30);
  h.sessions.connected(id);
}

// The plan is proposed, and the fingerprint the edit check compares with is taken.
async function proposeWatched(h: Harness, id: string): Promise<CardPlanView> {
  await propose(h, id, SMALL_PLAN);
  await vi.waitFor(() => expect(h.store.read(id).fingerprint).not.toBeNull(), { timeout: 5000 });
  return planOf(h, id);
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('BoardControl', () => {
  it('a proposal is checked and shown as pending', async () => {
    const h = await setup({ ids: 'random' });
    const id = await startCard(h);
    h.clock.now = 4_000;
    expect(h.control.control(id).plan).toBeNull();
    expect(h.control.pending(id)).toBe(false);

    const reply = await propose(h, id);

    expect(reply).toBe(PROPOSE_REPLY);
    const plan = planOf(h, id);
    expect(plan.id).toMatch(/^[0-9a-f]{16}$/);
    expect(plan).toEqual({
      id: plan.id,
      revision: 1,
      title: PLAN.title,
      summary: PLAN.summary,
      parts: [
        { path: 'src/a.ts', role: 'calls the check', kind: 'change', closest: null, alreadyExists: false },
        { path: 'src/b.ts', role: 'the helper it uses', kind: 'read', closest: null, alreadyExists: false },
        { path: 'src/gate/policy.ts', role: 'the check today', kind: 'missing', closest: 'src/policy/policy.ts', alreadyExists: false },
        { path: 'src/c.ts', role: 'the new home', kind: 'new', closest: null, alreadyExists: false },
      ],
      links: [{ from: 'src/a.ts', to: 'src/b.ts', source: 'agent' }],
      status: 'pending',
      editedBeforeAnswer: [],
      worktreeOutside: false,
      indexReady: true,
      gitless: false,
      proposedAt: 4_000,
      decidedAt: null,
    });
    expect(h.sessions.view().cards[id]!.control.plan).toEqual(plan);
    expect(h.control.pending(id)).toBe(true);
    expect(h.changes).toContain(id);

    expect(h.control.control(id).mcpConnected).toBe(true);
  });

  it('a proposal that does not fit the schema is rejected', async () => {
    const h = await setup();
    const id = await startCard(h);
    const rejected = (raw: unknown) => expect(Promise.resolve().then(() => h.control.toolsFor(id).propose(raw))).rejects.toThrow();

    await rejected('nonsense');
    await rejected({ ...PLAN, parts: [{ path: 'src/a.ts', role: 'x', kind: 'missing' }] });
    await rejected({ title: 'No parts' });

    expect(h.control.control(id).plan).toBeNull();
    expect(h.store.read(id).plans).toEqual([]);
  });

  it('a file that is not ignored counts as existing, a directory or an ignored file does not', async () => {
    const root = await makeRepo({ ...FILES, '.gitignore': 'dist/\n' });
    await put(root, { 'src/scratch.ts': 'untracked', 'dist/out.js': 'ignored' });
    const h = await setup({ root });
    const id = await startCard(h);

    await propose(h, id, {
      ...PLAN,
      links: [],
      parts: [
        { path: 'src/scratch.ts', role: 'untracked but there', kind: 'change' },
        { path: 'dist/out.js', role: 'ignored', kind: 'change' },
        { path: 'src/', role: 'a directory', kind: 'change' },
        { path: 'src/a.ts', role: 'tracked', kind: 'change' },
      ],
    });

    expect(planOf(h, id).parts.map((part) => [part.kind, part.alreadyExists])).toEqual([['change', false], ['missing', false], ['missing', false], ['change', false]]);
  });

  it('a worktree outside the root is checked with its tracked files mapped to the project root', async () => {
    const main = await makeRepo({ 'app/src/a.ts': 'a', 'app/src/x.ts': 'x', 'other/y.ts': 'y' });
    const tree = tempDir('ide-board-tree-');
    sh(main, 'worktree', 'add', '--detach', tree);
    rmSync(join(tree, 'app/src/x.ts'));
    const h = await setup({ root: join(main, 'app') });
    const id = await startCard(h);
    await send(h, id, 'tool-done', { cwd: tree });
    await vi.waitFor(() => expect(h.sessions.view().cards[id]!.workTop).toBe(tree), { timeout: 5000 });

    await propose(h, id, {
      ...PLAN,
      links: [],
      parts: [
        { path: 'src/x.ts', role: 'tracked, removed on disk here', kind: 'change' },
        { path: 'src/a.ts', role: 'tracked and there', kind: 'change' },
      ],
    });

    const plan = planOf(h, id);
    expect(plan.worktreeOutside).toBe(true);
    expect(plan.parts.map((part) => [part.path, part.kind])).toEqual([['src/x.ts', 'change'], ['src/a.ts', 'change']]);
  });

  it('a project without git is checked on disk and not watched for edits', async () => {
    const root = tempDir('ide-board-plain-');
    await put(root, { 'src/d.ts': 'd' });
    const h = await setup({ root });
    const id = await startCard(h);
    await send(h, id, 'tool-done', { cwd: root });
    await vi.waitFor(() => expect(h.sessions.view().cards[id]!.workTop).toBe(root), { timeout: 5000 });

    await propose(h, id, {
      ...PLAN,
      links: [],
      parts: [
        { path: 'src/d.ts', role: 'only on disk', kind: 'change' },
        { path: 'src/e.ts', role: 'not there', kind: 'new' },
      ],
    });
    expect(planOf(h, id)).toMatchObject({ gitless: true });
    expect(planOf(h, id).parts.map((part) => part.kind)).toEqual(['change', 'new']);

    await put(root, { 'src/d.ts': 'edited' });
    await send(h, id, 'turn-end');
    await settle();

    expect(h.store.read(id).fingerprint).toBeNull();
    expect(planOf(h, id).editedBeforeAnswer).toEqual([]);
  });

  it('a pending plan keeps the card at needs you', async () => {
    const h = await setup();
    const id = await startCard(h);
    await send(h, id, 'prompt', { prompt: 'Move the policy check' });
    expect(statusOf(h, id)).toBe('working');

    await propose(h, id);
    expect(statusOf(h, id)).toBe('needs-you');
    for (const signal of ['tool-done', 'turn-end', 'seen'] as const) {
      await send(h, id, signal);
      expect(statusOf(h, id)).toBe('needs-you');
    }

    answer(h, id);
    expect(h.control.pending(id)).toBe(false);
    expect(statusOf(h, id)).toBe('idle');
  });

  it('a second proposal is a new revision', async () => {
    const h = await setup();
    const id = await startCard(h);

    await propose(h, id);
    await propose(h, id);
    const second = planOf(h, id);
    expect(second.revision).toBe(2);
    expect(second.status).toBe('pending');
    expect(h.store.read(id).plans.map((plan) => [plan.revision, plan.status])).toEqual([[1, 'superseded'], [2, 'pending']]);

    await send(h, id, 'turn-end');
    answer(h, id, second);
    await propose(h, id);

    expect(planOf(h, id)).toMatchObject({ revision: 3, status: 'pending' });
    expect(h.store.read(id).plans.map((plan) => [plan.revision, plan.status])).toEqual([[1, 'superseded'], [2, 'approved'], [3, 'pending']]);
  });

  it("approve types the owner's answer", async () => {
    const h = await setup();
    const id = await startCard(h);
    await propose(h, id);
    await send(h, id, 'turn-end');
    h.clock.now = 2_000;
    h.input.mockClear();
    h.changes.length = 0;

    answer(h, id);
    await vi.advanceTimersByTimeAsync(100);

    expect(typedTexts(h)).toEqual(['Plan approved. Go ahead.']);
    expect(planOf(h, id)).toMatchObject({ status: 'approved', decidedAt: 2_000 });
    expect(h.changes).toContain(id);

    await send(h, id, 'prompt', { prompt: 'Plan approved. Go ahead.' });
    await propose(h, id);
    await send(h, id, 'turn-end');
    h.clock.now = 3_000;
    answer(h, id, planOf(h, id), { kind: 'approve', notes: [{ path: 'src/a.ts', text: 'Keep it small' }, { path: null, text: 'No new deps' }] });

    expect(typedTexts(h)).toEqual(['Plan approved. Go ahead.', 'Plan approved, with notes:\n1. src/a.ts: Keep it small\n- No new deps']);
    expect(planOf(h, id)).toMatchObject({ revision: 2, status: 'approved', decidedAt: 3_000 });
  });

  it("notes type the owner's notes and mark the plan notes", async () => {
    const h = await setup();
    const id = await startCard(h);
    await propose(h, id);
    await send(h, id, 'turn-end');
    h.clock.now = 2_500;

    answer(h, id, planOf(h, id), { kind: 'notes', notes: [{ path: 'src/a.ts', text: 'Keep it small' }, { path: null, text: 'No new deps' }] });

    expect(typedTexts(h)).toEqual(['Not approved yet. Notes on the plan:\n1. src/a.ts: Keep it small\n- No new deps\nRevise the plan and propose it again.']);
    expect(planOf(h, id)).toMatchObject({ revision: 1, status: 'notes', decidedAt: 2_500 });
    expect(h.control.pending(id)).toBe(false);
  });

  it('a second approve is refused and types nothing', async () => {
    const h = await setup();
    const id = await startCard(h);
    await propose(h, id);
    await send(h, id, 'turn-end');
    const plan = planOf(h, id);
    answer(h, id, plan);
    h.clock.now = 9_000;

    refuses(() => answer(h, id, plan), 'That plan was already answered.');
    refuses(() => answer(h, id, plan, { kind: 'notes', notes: [{ path: null, text: 'Wait' }] }), 'That plan was already answered.');

    expect(typedTexts(h)).toEqual(['Plan approved. Go ahead.']);
    expect(planOf(h, id)).toMatchObject({ status: 'approved', decidedAt: 1_000 });
  });

  it('approve on a stopped card changes nothing', async () => {
    const h = await setup();
    const id = await startCard(h);
    await propose(h, id);
    await send(h, id, 'turn-end');
    h.sessions.exited(id, 0);
    expect(statusOf(h, id)).toBe('stopped');

    refuses(() => answer(h, id), 'That session is not running.');

    expect(typedTexts(h)).toEqual([]);
    expect(planOf(h, id)).toMatchObject({ status: 'pending', decidedAt: null });
    expect(statusOf(h, id)).toBe('stopped');
  });

  it('a stale revision is refused', async () => {
    const h = await setup();
    const id = await startCard(h);
    await propose(h, id);
    const first = planOf(h, id);
    await propose(h, id);
    const second = planOf(h, id);
    await send(h, id, 'turn-end');

    refuses(() => answer(h, id, first), 'That plan was replaced by a newer one.');
    refuses(() => h.control.answerPlan(id, second.id, 1, APPROVE), 'That plan was replaced by a newer one.');

    expect(typedTexts(h)).toEqual([]);
    expect(planOf(h, id)).toMatchObject({ id: second.id, status: 'pending' });
    answer(h, id, second);
    expect(typedTexts(h)).toEqual(['Plan approved. Go ahead.']);
  });

  it('too long notes are refused with the count', async () => {
    const h = await setup();
    const id = await startCard(h);
    await propose(h, id);
    await send(h, id, 'turn-end');
    const note = (length: number) => ({ path: null, text: 'n'.repeat(length) });
    // 'Plan approved, with notes:' is 26 characters and each note adds a newline and '- ': 15 notes of 500 and one more.
    const notes = (last: number) => ({ kind: 'approve' as const, notes: [...Array.from({ length: 15 }, () => note(500)), note(last)] });

    refuses(() => answer(h, id, planOf(h, id), notes(427)), 'Your notes are too long to type: 8001 of 8000 characters.');
    expect(typedTexts(h)).toEqual([]);
    expect(planOf(h, id).status).toBe('pending');

    answer(h, id, planOf(h, id), notes(426));
    expect(typedTexts(h).map((text) => text.length)).toEqual([MAX_TYPED]);
    expect(planOf(h, id).status).toBe('approved');
  });

  it('a hand-typed prompt answers the plan in the terminal', async () => {
    const h = await setup();
    const claude = await startCard(h, 'claude');
    const codex = await startCard(h, 'codex');
    for (const id of [claude, codex]) {
      await propose(h, id);
      await send(h, id, 'turn-end');
      expect(statusOf(h, id)).toBe('needs-you');
    }
    h.clock.now = 9_000;

    await send(h, claude, 'prompt', { prompt: 'Looks fine, but keep it small' });
    h.sessions.input(codex, '\r');
    await settle();

    for (const id of [claude, codex]) {
      expect(planOf(h, id)).toMatchObject({ status: 'answered', decidedAt: 9_000 });
      expect(statusOf(h, id)).toBe('working');
    }
    expect(typedTexts(h)).toEqual([]);
  });

  it('a typed ask why on claude keeps the review pending', async () => {
    const h = await setup();
    const id = await startCard(h);
    await propose(h, id);
    await send(h, id, 'turn-end');
    const ask = 'Why did you change src/a.ts? It was not in the approved plan.';

    h.sessions.typeMessage(id, ask);
    await send(h, id, 'prompt', { prompt: ask });

    expect(planOf(h, id)).toMatchObject({ status: 'pending', decidedAt: null });
    expect(statusOf(h, id)).toBe('needs-you');
  });

  it('an edit before the answer flags the plan', async () => {
    const h = await setup();
    const id = await startCard(h);
    await proposeWatched(h, id);
    await put(h.root, { 'src/a.ts': 'edited', 'src/new.ts': 'new', 'src/b.ts': 'committed' });
    sh(h.root, 'add', 'src/b.ts');
    sh(h.root, 'commit', '-q', '-m', 'agent commit');

    await send(h, id, 'turn-end');

    await vi.waitFor(() => expect(planOf(h, id).editedBeforeAnswer).toEqual(['src/a.ts', 'src/b.ts', 'src/new.ts']), { timeout: 5000 });
    expect(planOf(h, id).status).toBe('pending');
  });

  it('the edited files are cut at 50', async () => {
    const h = await setup();
    const id = await startCard(h);
    await proposeWatched(h, id);
    const names = Array.from({ length: 60 }, (_, i) => `gen/f${String(i).padStart(2, '0')}.ts`);
    await put(h.root, Object.fromEntries(names.map((name) => [name, 'x'])));

    await send(h, id, 'turn-end');

    await vi.waitFor(() => expect(planOf(h, id).editedBeforeAnswer).toEqual([...names.slice(0, 50), '…']), { timeout: 5000 });
  });

  it('the plan is rechecked when the index becomes ready', async () => {
    const h = await setup({ ready: false });
    const id = await startCard(h);
    await propose(h, id, SMALL_PLAN);
    const before = planOf(h, id);
    expect(before).toMatchObject({ indexReady: false, links: [{ from: 'src/a.ts', to: 'src/b.ts', source: 'agent' }] });
    h.changes.length = 0;

    h.index.ready = true;
    h.index.edges = [{ from: 'src/a.ts', to: 'src/b.ts', kind: 'import' }];
    h.control.recheckPlans();

    await vi.waitFor(() => expect(planOf(h, id).links).toEqual([{ from: 'src/a.ts', to: 'src/b.ts', source: 'code' }]), { timeout: 5000 });
    expect(planOf(h, id)).toEqual({ ...before, indexReady: true, links: [{ from: 'src/a.ts', to: 'src/b.ts', source: 'code' }] });
    expect(h.changes).toContain(id);
  });

  it('a restart into a new conversation closes the pending plan, a resume keeps it', async () => {
    const h = await setup();
    const resumed = await startCard(h);
    const restarted = await startCard(h);
    for (const id of [resumed, restarted]) {
      await propose(h, id);
      await send(h, id, 'turn-end');
    }
    const kept = planOf(h, resumed);
    const closed = planOf(h, restarted);
    for (const id of [resumed, restarted]) await h.sessions.stop(id);

    await h.sessions.resume(resumed, 100, 30);
    await h.sessions.restart(restarted, 100, 30);

    expect(h.control.pending(restarted)).toBe(false);
    expect(h.control.control(restarted).plan?.status).not.toBe('pending');
    expect(statusOf(h, restarted)).toBe('idle');
    refuses(() => answer(h, restarted, closed), 'This plan was for an earlier conversation.');
    expect(typedTexts(h)).toEqual([]);

    expect(h.control.pending(resumed)).toBe(true);
    expect(planOf(h, resumed)).toMatchObject({ id: kept.id, status: 'pending' });
    expect(statusOf(h, resumed)).toBe('needs-you');
    answer(h, resumed, kept);
    expect(typedTexts(h)).toEqual(['Plan approved. Go ahead.']);
  });

  it('after a restart nothing from the earlier conversation is the card\'s plan', async () => {
    const h = await setup();
    const id = await startCard(h);
    await propose(h, id);
    await send(h, id, 'turn-end');
    answer(h, id);
    await vi.advanceTimersByTimeAsync(100);
    await propose(h, id);
    expect(h.store.read(id).plans.map((plan) => [plan.revision, plan.status])).toEqual([[1, 'approved'], [2, 'pending']]);
    await h.sessions.stop(id);

    await h.sessions.restart(id, 100, 30);

    expect(h.control.control(id).plan).toMatchObject({ revision: 2, status: 'superseded' });
    expect(h.sessions.view().cards[id]!.control.plan).toMatchObject({ revision: 2, status: 'superseded' });
    expect(h.control.pending(id)).toBe(false);
    expect(statusOf(h, id)).toBe('idle');
  });

  it('the approved plan is the latest approved or answered one of this conversation', async () => {
    const h = await setup();
    const id = await startCard(h);
    expect(h.control.approvedPlan(id)).toBeNull();

    await propose(h, id);
    expect(h.control.approvedPlan(id)).toBeNull();
    await send(h, id, 'turn-end');
    answer(h, id, planOf(h, id), { kind: 'notes', notes: [{ path: null, text: 'Split it' }] });
    await vi.advanceTimersByTimeAsync(100);
    expect(h.control.approvedPlan(id)).toBeNull();

    await propose(h, id);
    await send(h, id, 'turn-end');
    answer(h, id);
    await vi.advanceTimersByTimeAsync(100);
    expect(h.control.approvedPlan(id)).toMatchObject({ revision: 2, status: 'approved' });

    await propose(h, id);
    expect(h.control.approvedPlan(id)).toMatchObject({ revision: 2 });
    await send(h, id, 'turn-end');
    await send(h, id, 'prompt', { prompt: 'Go on, but keep it small' });
    expect(h.control.approvedPlan(id)).toMatchObject({ revision: 3, status: 'answered' });

    await restart(h, id);
    expect(h.control.approvedPlan(id)).toBeNull();
  });

  it('a restart leaves an approved plan read-only, and a second restart keeps it so', async () => {
    const h = await setup();
    const id = await startCard(h);
    await propose(h, id);
    await send(h, id, 'turn-end');
    answer(h, id);
    await vi.advanceTimersByTimeAsync(100);

    for (const times of [1, 2]) {
      await restart(h, id);
      expect(h.control.control(id).plan, `after restart ${times}`).toMatchObject({ revision: 1, status: 'superseded' });
      expect(h.control.approvedPlan(id)).toBeNull();
      expect(h.control.pending(id)).toBe(false);
      expect(statusOf(h, id)).toBe('idle');
    }
  });

  it("a proposal after a restart is the new conversation's pending plan", async () => {
    const h = await setup();
    const id = await startCard(h);
    await propose(h, id);
    await send(h, id, 'turn-end');
    answer(h, id);
    await vi.advanceTimersByTimeAsync(100);
    await restart(h, id);

    await propose(h, id);

    expect(h.control.control(id).plan).toMatchObject({ revision: 2, status: 'pending' });
    expect(h.control.pending(id)).toBe(true);
    expect(statusOf(h, id)).toBe('needs-you');
    await send(h, id, 'turn-end');
    answer(h, id);
    expect(typedTexts(h)).toEqual(['Plan approved. Go ahead.', 'Plan approved. Go ahead.']);
    expect(h.control.approvedPlan(id)).toMatchObject({ revision: 2, status: 'approved' });
  });

  it('removing a card drops its plans, and a proposal still being checked is refused', async () => {
    const h = await setup();
    const [gone, late] = [await startCard(h), await startCard(h)];
    await propose(h, gone);
    await propose(h, late);

    h.control.remove(gone);
    expect(h.control.control(gone).plan).toBeNull();
    expect(Object.keys(h.store.all())).toEqual([late]);

    const checking = propose(h, late);
    h.control.remove(late);
    await expect(checking).rejects.toThrow('This card is no longer on the board.');
    expect(h.store.all()).toEqual({});
  });

  it('an edit check that finishes after a fast approve still flags the plan', async () => {
    const slow = slowGit();
    const h = await setup({ git: slow.git });
    const id = await startCard(h);
    await proposeWatched(h, id);
    await put(h.root, { 'src/a.ts': 'edited' });
    slow.hold('status');
    await send(h, id, 'turn-end');
    await vi.waitFor(() => expect(slow.reached()).toBe(1), { timeout: 5000 });

    h.clock.now = 2_000;
    answer(h, id);
    await vi.advanceTimersByTimeAsync(100);
    expect(planOf(h, id)).toMatchObject({ status: 'approved', editedBeforeAnswer: [] });
    slow.release();

    await vi.waitFor(() => expect(planOf(h, id).editedBeforeAnswer).toEqual(['src/a.ts']), { timeout: 5000 });
    expect(planOf(h, id)).toMatchObject({ status: 'approved', decidedAt: 2_000 });
  });

  it('a proposal still being checked when the card restarts is refused', async () => {
    const slow = slowGit();
    const h = await setup({ git: slow.git });
    const id = await startCard(h);
    slow.hold('ls-files');
    const checking = propose(h, id);
    const refused = expect(checking).rejects.toThrow('This plan was for an earlier conversation.');
    await vi.waitFor(() => expect(slow.reached()).toBe(1), { timeout: 5000 });

    await restart(h, id);
    slow.release();

    await refused;
    expect(h.store.read(id).plans.filter((plan) => plan.status === 'pending')).toEqual([]);
    expect(h.control.pending(id)).toBe(false);
    expect(statusOf(h, id)).toBe('idle');
  });

  it('notes with no note in them are refused', async () => {
    const h = await setup();
    const id = await startCard(h);
    await propose(h, id);
    await send(h, id, 'turn-end');

    refuses(() => answer(h, id, planOf(h, id), { kind: 'notes', notes: [] }), 'Add a note first.');

    expect(typedTexts(h)).toEqual([]);
    expect(planOf(h, id)).toMatchObject({ status: 'pending', decidedAt: null });
  });

  describe('a button answer is refused while the agent cannot be answered', () => {
    it('waits for a running turn to end', async () => {
      const h = await setup();
      const id = await startCard(h);
      await send(h, id, 'prompt', { prompt: 'Move the policy check' });
      await propose(h, id);
      expect(statusOf(h, id)).toBe('needs-you');

      refuses(() => answer(h, id), WORKING);

      expect(typedTexts(h)).toEqual([]);
      expect(planOf(h, id).status).toBe('pending');
      await send(h, id, 'turn-end');
      answer(h, id);
      expect(typedTexts(h)).toEqual(['Plan approved. Go ahead.']);
    });

    it('waits while the CLI asks for permission', async () => {
      const h = await setup();
      const id = await startCard(h);
      await send(h, id, 'prompt', { prompt: 'Move the policy check' });
      await propose(h, id);

      await send(h, id, 'permission');
      refuses(() => answer(h, id), ASKING);
      expect(typedTexts(h)).toEqual([]);

      await send(h, id, 'tool-done');
      refuses(() => answer(h, id), WORKING);

      await send(h, id, 'turn-end');
      answer(h, id);
      expect(typedTexts(h)).toEqual(['Plan approved. Go ahead.']);
    });

    it('waits at a startup question', async () => {
      const h = await setup();
      const id = await startCard(h);
      await propose(h, id);

      h.sessions.output(id, 'Do you trust the files in this folder?');
      await vi.advanceTimersByTimeAsync(2000);
      refuses(() => answer(h, id), ASKING);

      expect(typedTexts(h)).toEqual([]);
      expect(planOf(h, id).status).toBe('pending');
    });
  });
});
