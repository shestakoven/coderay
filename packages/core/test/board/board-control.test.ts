import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { MAX_TYPED } from '@ide/protocol';
import type { CardEngine, CardPlanView, CardReviewView, CardStatus, FileEdge, PlanAnswerInput, ReviewAnswerInput, ReviewFileView } from '@ide/protocol';
import { BoardControl } from '../../src/board/board-control';
import { PROPOSE_REPLY, REVIEW_REPLY } from '../../src/board/board-mcp';
import { BoardSessions } from '../../src/board/board-sessions';
import { BoardError, BoardStore } from '../../src/board/board-store';
import type { CardCommands } from '../../src/board/card-launch';
import { CardControlStore } from '../../src/board/card-control-store';
import type { BoardEvent, StatusSignal } from '../../src/board/card-status';
import { LaunchSettingsStore } from '../../src/board/launch-settings';
import { createRun, type GitRun } from '../../src/git/git-run';
import { ShadowRepo } from '../../src/history/shadow';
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
  home: string;
  shadowRepo: ShadowRepo | null;
}

interface SetupOptions {
  root?: string;
  // Handed over to start the same core again over the files it left.
  home?: string;
  shadowRepo?: ShadowRepo;
  ready?: boolean;
  ids?: 'counted' | 'random';
  git?: (cwd: string) => GitRun;
  // Reviews count changed files from a real shadow repo in a tmp dir.
  shadow?: boolean;
  quietMs?: number;
}

async function setup(options: SetupOptions = {}): Promise<Harness> {
  const root = options.root ?? (await makeRepo(FILES));
  const home = options.home ?? tempDir('ide-board-control-home-');
  const shadow = options.shadowRepo ?? (options.shadow ? await ShadowRepo.open(tempDir('ide-board-control-shadow-')) : null);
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
    ...(options.quietMs === undefined ? {} : { quietMs: options.quietMs }),
  });
  let sequence = 0;
  control = new BoardControl({
    root, store, sessions, indexed: () => index.files, edges: () => index.edges, indexReady: () => index.ready, now: () => clock.now,
    ...(options.git ? { git: options.git } : {}),
    ...(shadow === null ? {} : { shadow: () => Promise.resolve(shadow) }),
    ...(options.ids === 'random' ? {} : { newId: () => (sequence += 1).toString(16).padStart(16, '0') }),
  });
  const changes: string[] = [];
  control.onChange((cardId) => changes.push(cardId));
  return { sessions, control, store, input, index, clock, changes, columnId: board.read().columns[0]!.id, root, home, shadowRepo: shadow };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(0);
}

async function startCard(h: Harness, engine: CardEngine = 'claude'): Promise<string> {
  const id = await h.sessions.start(h.columnId, { engine, accountId: null, model: null }, 100, 30);
  h.sessions.connected(id);
  await vi.advanceTimersByTimeAsync(2_000);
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
  await vi.advanceTimersByTimeAsync(2_000);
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
        { path: 'src/a.ts', role: 'calls the check', kind: 'change', closest: null, alreadyExists: false, why: null },
        { path: 'src/b.ts', role: 'the helper it uses', kind: 'read', closest: null, alreadyExists: false, why: null },
        { path: 'src/gate/policy.ts', role: 'the check today', kind: 'missing', closest: 'src/policy/policy.ts', alreadyExists: false, why: null },
        { path: 'src/c.ts', role: 'the new home', kind: 'new', closest: null, alreadyExists: false, why: null },
      ],
      links: [{ from: 'src/a.ts', to: 'src/b.ts', source: 'agent', label: null }],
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
    h.sessions.input(codex, 'go');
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

    await vi.waitFor(() => expect(planOf(h, id).links).toEqual([{ from: 'src/a.ts', to: 'src/b.ts', source: 'code', label: null }]), { timeout: 5000 });
    expect(planOf(h, id)).toEqual({ ...before, indexReady: true, links: [{ from: 'src/a.ts', to: 'src/b.ts', source: 'code', label: null }] });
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
    await vi.advanceTimersByTimeAsync(2_000);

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

const lines = (...rows: string[]): string => rows.map((row) => `${row}\n`).join('');

const ACCEPT: ReviewAnswerInput = { kind: 'accept' };
const ALREADY_ANSWERED = 'That review was already answered.';
const NOT_IN_REVIEW = 'That file is not in this review.';

// Against FILES: a.ts gains two lines and loses one, c.ts is new, policy.ts changes its only line.
const A_EDITED = lines("import { b } from './b';", 'export const a = b + 1;', 'export const more = 2;');
const C_NEW = lines('export const c = 1;', 'export const d = 2;', 'export const e = 3;');
const POLICY_EDITED = lines('export const policy = 2;');
const B_EDITED = lines('export const b = 3;');

const REVIEWED_PLAN = {
  title: 'Move the check',
  summary: 'The check moves next to the other policy code.',
  parts: [
    { path: 'src/a.ts', role: 'calls the check', kind: 'change' },
    { path: 'src/b.ts', role: 'planned, then left alone', kind: 'change' },
    { path: 'src/c.ts', role: 'the new home', kind: 'new' },
  ],
  links: [],
};

const view = (path: string, kind: ReviewFileView['kind'], op: ReviewFileView['op'], added: number, removed: number): ReviewFileView =>
  ({ path, kind, op, added, removed, binary: false, tooLarge: false, alsoChangedBy: null });

// The card's launch span is recorded, so the edits a test makes next are the agent's.
async function startSpanned(h: Harness, engine: CardEngine = 'claude'): Promise<string> {
  const id = await startCard(h, engine);
  await vi.waitFor(() => expect(h.store.read(id).spans[h.root]).toBeDefined(), { timeout: 5000 });
  return id;
}

const spanStart = (h: Harness, id: string): number | undefined => h.store.read(id).spans[h.root]?.at;
const reviewOf = (h: Harness, id: string): CardReviewView => h.control.control(id).review!;
const show = (h: Harness, id: string, files: string[], summary = 'Done.'): Promise<string> => h.control.toolsFor(id).review({ summary, files });
const respond = (h: Harness, id: string, input: ReviewAnswerInput, review: CardReviewView = reviewOf(h, id)): void => h.control.answerReview(id, review.id, input);

// The plan is approved at `at`, and the span a review counts from starts then.
async function approveAt(h: Harness, id: string, plan: object, at: number): Promise<CardPlanView> {
  await propose(h, id, plan);
  await send(h, id, 'turn-end');
  const proposed = planOf(h, id);
  h.clock.now = at;
  answer(h, id, proposed);
  await vi.waitFor(() => expect(spanStart(h, id)).toBe(at), { timeout: 5000 });
  return proposed;
}

async function refusesLater(run: () => Promise<unknown>, message: string): Promise<void> {
  const error = await Promise.resolve().then(run).then(() => null, (reason: unknown) => reason as Error);
  expect(error).toBeInstanceOf(BoardError);
  expect(error?.message).toBe(message);
}

// Counts the file lists a review computes: each one starts with `diff --name-status`.
function countingGit() {
  const state = { computations: 0 };
  return {
    git: (cwd: string): GitRun => {
      const run = createRun(cwd);
      return (args, options) => {
        if (args.includes('--name-status')) state.computations += 1;
        return run(args, options);
      };
    },
    computations: (): number => state.computations,
    reset(): void {
      state.computations = 0;
    },
  };
}

// A git whose first `diff --name-status` returns its answer only after `release()`: the file list it read is out of date by then.
function gatedGit() {
  const state = { armed: false, held: false, inFlight: 0, open: Promise.resolve(), release: () => {} };
  return {
    git: (cwd: string): GitRun => {
      const run = createRun(cwd);
      return async (args, options) => {
        state.inFlight += 1;
        try {
          const out = await run(args, options);
          if (state.armed && args.includes('--name-status')) {
            state.armed = false;
            state.held = true;
            await state.open;
          }
          return out;
        } finally {
          state.inFlight -= 1;
        }
      };
    },
    hold(): void {
      state.armed = true;
      state.open = new Promise<void>((resolve) => {
        state.release = resolve;
      });
    },
    release: (): void => state.release(),
    held: (): boolean => state.held,
    inFlight: (): number => state.inFlight,
  };
}

describe('BoardControl reviews', () => {
  it('a review is checked against the span and the plan', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    await put(h.root, { 'src/b.ts': lines('export const b = 2;') });
    const plan = await approveAt(h, id, REVIEWED_PLAN, 5_000);
    await put(h.root, { 'src/a.ts': A_EDITED, 'src/c.ts': C_NEW, 'src/policy/policy.ts': POLICY_EDITED, 'notes.txt': lines('todo') });
    h.index.edges = [{ from: 'src/a.ts', to: 'src/c.ts', kind: 'import' }, { from: 'src/a.ts', to: 'src/b.ts', kind: 'import' }];
    h.clock.now = 6_000;
    h.changes.length = 0;

    const reply = await show(h, id, ['./src/a.ts', join(h.root, 'src/c.ts'), 'src/policy/policy.ts', 'src/ghost.ts'], 'Moved the check.');

    expect(reply).toBe(REVIEW_REPLY);
    expect(reviewOf(h, id)).toEqual({
      id: expect.any(String), source: 'agent', summary: 'Moved the check.', status: 'pending', planId: plan.id, spanFrom: 5_000,
      computedAt: 6_000, decidedAt: null, worktreeOutside: false, gitless: false,
      links: [{ from: 'src/a.ts', to: 'src/c.ts', source: 'code', label: null }],
      files: [
        view('src/policy/policy.ts', 'off-plan', '~', 1, 1),
        view('notes.txt', 'unreported', '+', 1, 0),
        view('src/a.ts', 'as-planned', '~', 2, 1),
        view('src/c.ts', 'as-planned', '+', 3, 0),
        expect.objectContaining({ path: 'src/ghost.ts', kind: 'reported-unchanged', added: 0, removed: 0, binary: false, tooLarge: false, alsoChangedBy: null }),
        view('src/b.ts', 'not-changed', '~', 0, 0),
      ],
    });
    expect(h.sessions.view().cards[id]!.control.review).toEqual(reviewOf(h, id));
    expect(h.control.pending(id)).toBe(true);
    expect(statusOf(h, id)).toBe('needs-you');
    expect(h.changes).toContain(id);
  });

  it('a review that does not fit the schema is rejected', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    const rejected = (raw: unknown) => expect(Promise.resolve().then(() => h.control.toolsFor(id).review(raw))).rejects.toThrow();

    await rejected('nonsense');
    await rejected({ summary: 'No files' });
    await rejected({ summary: 'Files that are not paths', files: [1] });

    expect(h.control.control(id).review).toBeNull();
    expect(h.control.pending(id)).toBe(false);

    await show(h, id, ['src/a.ts']);
    expect(reviewOf(h, id)).toMatchObject({ status: 'pending' });
  });

  it('a review has no links before the index is ready', async () => {
    const h = await setup({ shadow: true, ready: false });
    const id = await startSpanned(h);
    await put(h.root, { 'src/a.ts': A_EDITED, 'src/c.ts': C_NEW });
    h.index.edges = [{ from: 'src/a.ts', to: 'src/c.ts', kind: 'import' }];

    await show(h, id, ['src/a.ts', 'src/c.ts']);

    expect(reviewOf(h, id).files.map((file) => file.path)).toEqual(['src/a.ts', 'src/c.ts']);
    expect(reviewOf(h, id).links).toEqual([]);
  });

  it('a file another card reported is marked, and left out when this card did not report it', async () => {
    const h = await setup({ shadow: true });
    const first = await startSpanned(h, 'claude');
    const second = await startSpanned(h, 'codex');
    await put(h.root, { 'src/a.ts': A_EDITED, 'src/c.ts': C_NEW });

    await show(h, first, ['src/a.ts', 'src/c.ts']);
    await show(h, second, ['src/a.ts']);

    expect(reviewOf(h, first).files.map((file) => [file.path, file.alsoChangedBy])).toEqual([['src/a.ts', null], ['src/c.ts', null]]);
    expect(reviewOf(h, second).files).toEqual([{ ...view('src/a.ts', 'no-plan', '~', 2, 1), alsoChangedBy: h.sessions.view().cards[first]!.title }]);
  });

  it('an on-demand review has no plan comparison', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    await approveAt(h, id, REVIEWED_PLAN, 5_000);
    await put(h.root, { 'src/a.ts': A_EDITED, 'src/c.ts': C_NEW });
    h.clock.now = 7_000;
    expect(h.control.control(id).review).toBeNull();
    expect(h.control.control(id).filesChanged).toBeNull();

    await h.control.refresh(id);

    expect(reviewOf(h, id)).toMatchObject({ source: 'owner', summary: null, status: null, planId: null, spanFrom: 5_000, computedAt: 7_000, decidedAt: null, gitless: false, links: [] });
    expect(reviewOf(h, id).files).toEqual([view('src/a.ts', 'no-plan', '~', 2, 1), view('src/c.ts', 'no-plan', '+', 3, 0)]);
    expect(h.control.control(id).filesChanged).toBe(2);
    expect(h.control.pending(id)).toBe(false);
    expect(statusOf(h, id)).toBe('idle');
  });

  it('accept types the answer and starts a new span', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    await put(h.root, { 'src/a.ts': A_EDITED });
    await show(h, id, ['src/a.ts']);
    await send(h, id, 'turn-end');
    h.clock.now = 8_000;
    h.changes.length = 0;

    respond(h, id, ACCEPT);

    expect(typedTexts(h)).toEqual(['Changes accepted.']);
    expect(reviewOf(h, id)).toMatchObject({ status: 'accepted', decidedAt: 8_000 });
    expect(h.control.pending(id)).toBe(false);
    expect(statusOf(h, id)).toBe('idle');
    expect(h.changes).toContain(id);
    await vi.waitFor(() => expect(spanStart(h, id)).toBe(8_000), { timeout: 5000 });
    expect(Object.keys(h.store.read(id).spans)).toEqual([h.root]);

    await put(h.root, { 'src/b.ts': B_EDITED });
    h.clock.now = 9_000;
    await h.control.refresh(id);

    expect(reviewOf(h, id)).toMatchObject({ source: 'owner', spanFrom: 8_000 });
    expect(reviewOf(h, id).files).toEqual([view('src/b.ts', 'no-plan', '~', 1, 1)]);
  });

  it('a second accept is refused', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    await show(h, id, []);
    await send(h, id, 'turn-end');
    const review = reviewOf(h, id);
    respond(h, id, ACCEPT, review);
    h.clock.now = 9_000;

    refuses(() => respond(h, id, ACCEPT, review), ALREADY_ANSWERED);
    refuses(() => respond(h, id, { kind: 'send-back', notes: ['Wait'] }, review), ALREADY_ANSWERED);

    expect(typedTexts(h)).toEqual(['Changes accepted.']);
    expect(reviewOf(h, id)).toMatchObject({ status: 'accepted', decidedAt: 1_000 });
  });

  it('send back types the notes and keeps the span', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    await put(h.root, { 'src/a.ts': A_EDITED });
    await show(h, id, ['src/a.ts']);
    await send(h, id, 'turn-end');
    const first = reviewOf(h, id);
    const long = Array.from({ length: 16 }, () => 'n'.repeat(500));
    const longText = ['Changes sent back. Notes:', ...long.map((note) => `- ${note}`), 'Fix these and show the review again.'].join('\n');

    refuses(() => respond(h, id, { kind: 'send-back', notes: [] }, first), 'Add a note first.');
    refuses(() => respond(h, id, { kind: 'send-back', notes: long }, first), `Your notes are too long to type: ${longText.length} of ${MAX_TYPED} characters.`);
    expect(typedTexts(h)).toEqual([]);
    expect(reviewOf(h, id).status).toBe('pending');
    h.clock.now = 3_000;
    respond(h, id, { kind: 'send-back', notes: ['Keep the helper', 'Add a test'] }, first);

    expect(typedTexts(h)).toEqual(['Changes sent back. Notes:\n- Keep the helper\n- Add a test\nFix these and show the review again.']);
    expect(reviewOf(h, id)).toMatchObject({ status: 'sent-back', decidedAt: 3_000 });
    expect(h.control.pending(id)).toBe(false);
    expect(statusOf(h, id)).toBe('idle');

    await put(h.root, { 'src/b.ts': B_EDITED });
    await show(h, id, ['src/a.ts', 'src/b.ts'], 'Fixed.');
    const second = reviewOf(h, id);
    expect(second.id).not.toBe(first.id);
    expect(second).toMatchObject({ status: 'pending', summary: 'Fixed.', spanFrom: 1_000 });
    expect(second.files.map((file) => file.path)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  // The review an agent shows without a plan: a.ts reported, notes.txt changed but not reported, ghost.ts reported but unchanged.
  async function askable(h: Harness): Promise<{ id: string; review: CardReviewView }> {
    const id = await startSpanned(h);
    await put(h.root, { 'src/a.ts': A_EDITED, 'notes.txt': lines('todo') });
    await show(h, id, ['src/a.ts', 'src/ghost.ts']);
    await send(h, id, 'turn-end');
    return { id, review: reviewOf(h, id) };
  }

  it('ask why types the prepared question', async () => {
    const h = await setup({ shadow: true });
    const { id, review } = await askable(h);
    expect(review.files.map((file) => [file.path, file.kind])).toEqual([['notes.txt', 'unreported'], ['src/a.ts', 'no-plan'], ['src/ghost.ts', 'reported-unchanged']]);

    respond(h, id, { kind: 'ask-why', path: 'notes.txt' }, review);
    await vi.advanceTimersByTimeAsync(100);
    await send(h, id, 'turn-end');
    respond(h, id, { kind: 'ask-why', path: 'src/ghost.ts' }, review);

    expect(typedTexts(h)).toEqual([
      'notes.txt changed but was not in your review. Did you change it?',
      'You reported src/ghost.ts as changed, but it did not change. Why?',
    ]);
    expect(reviewOf(h, id)).toMatchObject({ id: review.id, status: 'pending', decidedAt: null });
    expect(h.control.pending(id)).toBe(true);
    expect(statusOf(h, id)).toBe('needs-you');
    refuses(() => respond(h, id, { kind: 'ask-why', path: 'src/b.ts' }, review), NOT_IN_REVIEW);
    expect(typedTexts(h)).toHaveLength(2);
  });

  it('a hand-typed prompt answers the review in the terminal', async () => {
    const h = await setup({ shadow: true });
    const claude = await startSpanned(h, 'claude');
    const codex = await startSpanned(h, 'codex');
    for (const id of [claude, codex]) {
      await show(h, id, []);
      await send(h, id, 'turn-end');
      expect(statusOf(h, id)).toBe('needs-you');
    }
    h.clock.now = 9_000;

    await send(h, claude, 'prompt', { prompt: 'Looks fine, but rename it' });
    h.sessions.input(codex, 'go');
    h.sessions.input(codex, '\r');
    await settle();

    for (const id of [claude, codex]) {
      expect(reviewOf(h, id)).toMatchObject({ status: 'answered', decidedAt: 9_000 });
      expect(statusOf(h, id)).toBe('working');
    }
    expect(typedTexts(h)).toEqual([]);
  });

  it('a typed ask why on claude keeps the review pending', async () => {
    const h = await setup({ shadow: true });
    const { id } = await askable(h);

    respond(h, id, { kind: 'ask-why', path: 'notes.txt' });
    await send(h, id, 'prompt', { prompt: 'notes.txt changed but was not in your review. Did you change it?' });

    expect(reviewOf(h, id)).toMatchObject({ status: 'pending', decidedAt: null });
    expect(statusOf(h, id)).toBe('needs-you');

    await send(h, id, 'turn-end');
    await send(h, id, 'prompt', { prompt: 'Fine, keep it' });
    expect(reviewOf(h, id).status).toBe('answered');
  });

  it('files changed follows turn ends with a debounce', async () => {
    const counter = countingGit();
    const h = await setup({ shadow: true, git: counter.git, quietMs: 50 });
    const filesChanged = (id: string): number | null => h.control.control(id).filesChanged;
    const claude = await startSpanned(h, 'claude');
    expect(filesChanged(claude)).toBeNull();
    counter.reset();

    await put(h.root, { 'src/a.ts': A_EDITED });
    await send(h, claude, 'turn-end');
    await vi.advanceTimersByTimeAsync(300);
    await put(h.root, { 'src/b.ts': B_EDITED });
    await send(h, claude, 'turn-end');
    await vi.waitFor(() => expect(filesChanged(claude)).toBe(2), { timeout: 5000 });
    expect(counter.computations()).toBe(1);

    await put(h.root, { 'src/c.ts': C_NEW });
    await send(h, claude, 'turn-end');
    await vi.waitFor(() => expect(filesChanged(claude)).toBe(3), { timeout: 5000 });
    expect(counter.computations()).toBe(2);

    const quiet = await startSpanned(h, 'opencode');
    counter.reset();
    await put(h.root, { 'src/d.ts': C_NEW });
    h.sessions.input(quiet, 'fix it');
    await settle();
    h.sessions.input(quiet, '\r');
    await settle();
    h.sessions.output(quiet, 'tick');
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(filesChanged(quiet)).toBe(1), { timeout: 5000 });
    expect(counter.computations()).toBe(1);
  });

  it('diff refuses a path outside the review', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    await refusesLater(() => h.control.diff(id, 'src/a.ts'), NOT_IN_REVIEW);
    await put(h.root, { 'src/a.ts': A_EDITED });
    await h.control.refresh(id);

    for (const path of ['src/b.ts', 'src/nowhere.ts', '../outside.txt']) await refusesLater(() => h.control.diff(id, path), NOT_IN_REVIEW);

    expect(await h.control.diff(id, 'src/a.ts')).toMatchObject({ added: 2, removed: 1 });
  });

  // The agent moves into a linked worktree outside the project at `at`, and the span for it is recorded.
  async function intoWorktree(h: Harness, id: string, at: number): Promise<string> {
    const tree = tempDir('ide-board-control-tree-');
    sh(h.root, 'worktree', 'add', '-q', '--detach', tree);
    h.clock.now = at;
    await send(h, id, 'tool-done', { cwd: tree });
    await vi.waitFor(() => expect(h.sessions.view().cards[id]!.workTop).toBe(tree), { timeout: 5000 });
    await vi.waitFor(() => expect(Object.keys(h.store.read(id).spans).sort()).toEqual([h.root, tree].sort()), { timeout: 5000 });
    return tree;
  }

  it('a review made in a worktree outside the project counts from its oldest span and has no code links', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    const tree = await intoWorktree(h, id, 3_000);
    await put(tree, { 'src/a.ts': A_EDITED });
    await put(h.root, { 'src/c.ts': C_NEW });
    h.index.edges = [{ from: 'src/a.ts', to: 'src/c.ts', kind: 'import' }];

    await show(h, id, ['src/a.ts', 'src/c.ts']);

    expect(reviewOf(h, id)).toMatchObject({ spanFrom: 1_000, worktreeOutside: true, links: [] });
    expect(reviewOf(h, id).files.map((file) => file.path)).toEqual(['src/a.ts', 'src/c.ts']);
  });

  it('diff returns the hunks of a file against the span that holds it', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    const tree = await intoWorktree(h, id, 3_000);
    await put(tree, { 'src/a.ts': lines("import { b } from './b';", 'export const a = b + 1;') });
    await put(h.root, { 'src/c.ts': lines('export const c = 1;', 'export const d = 2;') });
    await h.control.refresh(id);

    expect(await h.control.diff(id, 'src/a.ts')).toEqual({
      binary: false, truncated: false, missing: false, added: 1, removed: 1,
      hunks: [{
        oldStart: 1, oldLines: 2, newStart: 1, newLines: 2,
        lines: [{ op: 'context', text: "import { b } from './b';" }, { op: 'del', text: 'export const a = b;' }, { op: 'add', text: 'export const a = b + 1;' }],
      }],
    });
    expect(await h.control.diff(id, 'src/c.ts')).toMatchObject({
      added: 2, removed: 0, hunks: [{ lines: [{ op: 'add', text: 'export const c = 1;' }, { op: 'add', text: 'export const d = 2;' }] }],
    });
  });

  it('a replaced review and an on-demand review cannot be answered', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    await show(h, id, []);
    const replaced = reviewOf(h, id);
    await show(h, id, [], 'Once more.');
    await send(h, id, 'turn-end');

    refuses(() => respond(h, id, ACCEPT, replaced), 'That review was replaced by a newer one.');
    expect(reviewOf(h, id)).toMatchObject({ status: 'pending', summary: 'Once more.' });

    await send(h, id, 'turn-end');
    respond(h, id, ACCEPT);
    await h.control.refresh(id);
    refuses(() => respond(h, id, ACCEPT), 'An on-demand review has nothing to answer.');
    expect(typedTexts(h)).toEqual(['Changes accepted.']);
  });

  it('a review of another card that ended before this one began does not claim its edits', async () => {
    const h = await setup({ shadow: true });
    const first = await startSpanned(h, 'claude');
    await put(h.root, { 'src/a.ts': A_EDITED });
    await show(h, first, ['src/a.ts']);
    await send(h, first, 'turn-end');
    h.clock.now = 2_000;
    respond(h, first, ACCEPT);
    h.clock.now = 3_000;
    const second = await startSpanned(h, 'codex');
    await put(h.root, { 'src/a.ts': `${A_EDITED}export const again = 3;\n` });

    await show(h, second, []);

    expect(reviewOf(h, second).files).toEqual([view('src/a.ts', 'unreported', '~', 1, 0)]);
  });

  it('a review lists at most 500 files, the flagged ones first, while files changed keeps the total', async () => {
    const names = Array.from({ length: 502 }, (_, i) => `gen/f${String(i).padStart(3, '0')}.ts`);
    const root = await makeRepo(Object.fromEntries(names.map((name) => [name, 'one\n'])));
    const h = await setup({ root, shadow: true });
    const id = await startSpanned(h);
    await put(root, Object.fromEntries(names.map((name) => [name, 'two\n'])));

    await show(h, id, names.slice(0, 500));

    const { files } = reviewOf(h, id);
    expect(files).toHaveLength(500);
    expect(files.slice(0, 2).map((file) => [file.path, file.kind])).toEqual([['gen/f500.ts', 'unreported'], ['gen/f501.ts', 'unreported']]);
    expect(files.at(-1)!.path).toBe('gen/f497.ts');
    expect(h.control.control(id).filesChanged).toBe(502);
  });

  it('a review closed by a restart ends there, so a later change of another card is not dropped', async () => {
    const h = await setup({ shadow: true });
    const first = await startSpanned(h, 'claude');
    await put(h.root, { 'src/a.ts': A_EDITED });
    await show(h, first, ['src/a.ts']);
    await send(h, first, 'turn-end');
    h.clock.now = 2_000;
    await restart(h, first);
    expect(h.control.pending(first)).toBe(false);
    h.clock.now = 3_000;
    const second = await startSpanned(h, 'codex');
    await put(h.root, { 'src/a.ts': `${A_EDITED}export const again = 3;\n` });

    await show(h, second, []);

    expect(reviewOf(h, second).files).toEqual([view('src/a.ts', 'unreported', '~', 1, 0)]);
  });

  it('the diff of an accepted review still reads from the spans it was counted against after a core restart', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    await put(h.root, { 'src/a.ts': A_EDITED });
    await show(h, id, ['src/a.ts']);
    await send(h, id, 'turn-end');
    h.clock.now = 8_000;
    respond(h, id, ACCEPT);
    await vi.waitFor(() => expect(spanStart(h, id)).toBe(8_000), { timeout: 5000 });

    const again = await setup({ root: h.root, home: h.home, shadowRepo: h.shadowRepo! });

    expect(reviewOf(again, id)).toMatchObject({ status: 'accepted' });
    expect(await again.control.diff(id, 'src/a.ts')).toMatchObject({ added: 2, removed: 1 });
  });

  it('a slow earlier count does not overwrite a newer one', async () => {
    const gate = gatedGit();
    const h = await setup({ shadow: true, git: gate.git });
    const id = await startSpanned(h);
    const filesChanged = (): number | null => h.control.control(id).filesChanged;
    await put(h.root, { 'src/a.ts': A_EDITED });
    gate.hold();
    await send(h, id, 'turn-end');
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(gate.held()).toBe(true), { timeout: 5000 });
    await put(h.root, { 'src/b.ts': B_EDITED });
    await send(h, id, 'turn-end');
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(filesChanged()).toBe(2), { timeout: 5000 });

    gate.release();
    await vi.waitFor(() => expect(gate.inFlight()).toBe(0), { timeout: 5000 });
    await settle();

    expect(filesChanged()).toBe(2);
  });

  it('a review starts at the span its files were counted against, even when a span job ends meanwhile', async () => {
    const gate = gatedGit();
    const h = await setup({ shadow: true, git: gate.git });
    const id = await startSpanned(h);
    await propose(h, id, { ...REVIEWED_PLAN, parts: [REVIEWED_PLAN.parts[0]!] });
    await put(h.root, { 'src/a.ts': A_EDITED });
    gate.hold();
    const showing = show(h, id, ['src/a.ts']);
    await vi.waitFor(() => expect(gate.held()).toBe(true), { timeout: 5000 });
    h.clock.now = 5_000;
    await send(h, id, 'prompt', { prompt: 'Go ahead' });
    await vi.waitFor(() => expect(spanStart(h, id)).toBe(5_000), { timeout: 5000 });

    gate.release();
    await showing;

    expect(reviewOf(h, id).files.map((file) => file.path)).toEqual(['src/a.ts']);
    expect(reviewOf(h, id).spanFrom).toBe(1_000);
  });

  it('real changes keep their place in the list when the agent reports many unchanged paths', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    await put(h.root, { 'src/a.ts': A_EDITED, 'src/b.ts': B_EDITED, 'src/policy/policy.ts': POLICY_EDITED, 'notes.txt': lines('todo'), 'other.txt': lines('more') });
    const real = ['src/a.ts', 'src/b.ts', 'src/policy/policy.ts'];
    const ghosts = Array.from({ length: 497 }, (_, i) => `gen/ghost${String(i).padStart(3, '0')}.ts`);

    await show(h, id, [...real, ...ghosts]);

    const { files } = reviewOf(h, id);
    expect(files).toHaveLength(500);
    expect(files.filter((file) => file.kind === 'unreported').map((file) => file.path)).toEqual(['notes.txt', 'other.txt']);
    expect(files.filter((file) => file.kind === 'no-plan').map((file) => file.path).sort()).toEqual([...real].sort());
    expect(h.control.control(id).filesChanged).toBe(5);
  });

  it('a gitless project gets an empty gitless review', async () => {
    const root = tempDir('ide-board-plain-');
    await put(root, { 'src/d.ts': 'd' });
    const h = await setup({ root, shadow: true });
    const id = await startCard(h);
    await send(h, id, 'tool-done', { cwd: root });
    await vi.waitFor(() => expect(h.sessions.view().cards[id]!.workTop).toBe(root), { timeout: 5000 });
    await put(root, { 'src/d.ts': 'edited', 'src/new.ts': 'new' });
    h.clock.now = 4_000;

    await h.control.refresh(id);

    expect(reviewOf(h, id)).toMatchObject({ source: 'owner', status: null, gitless: true, files: [], links: [], computedAt: 4_000, decidedAt: null });
    expect(h.control.control(id).filesChanged).toBeNull();
    expect(h.control.pending(id)).toBe(false);

    await show(h, id, ['src/d.ts', 'src/new.ts']);

    expect(reviewOf(h, id)).toMatchObject({ source: 'agent', status: 'pending', gitless: true, files: [] });
    expect(h.control.pending(id)).toBe(true);
  });

  it('a review answer is refused while the agent is working, asking or stopped', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    await put(h.root, { 'notes.txt': lines('todo') });
    await send(h, id, 'prompt', { prompt: 'Tidy the notes' });
    await show(h, id, []);
    expect(statusOf(h, id)).toBe('needs-you');

    refuses(() => respond(h, id, ACCEPT), WORKING);
    await send(h, id, 'permission');
    refuses(() => respond(h, id, { kind: 'send-back', notes: ['Redo it'] }), ASKING);
    await send(h, id, 'tool-done');
    refuses(() => respond(h, id, { kind: 'ask-why', path: 'notes.txt' }), WORKING);
    h.sessions.exited(id, 0);
    refuses(() => respond(h, id, ACCEPT), 'That session is not running.');

    expect(typedTexts(h)).toEqual([]);
    expect(reviewOf(h, id)).toMatchObject({ status: 'pending', decidedAt: null });
  });

  it('a restart into a new conversation closes the pending review, a resume keeps it', async () => {
    const h = await setup({ shadow: true });
    const resumed = await startSpanned(h);
    const restarted = await startSpanned(h);
    for (const id of [resumed, restarted]) {
      await show(h, id, []);
      await send(h, id, 'turn-end');
    }
    const kept = reviewOf(h, resumed);
    const closed = reviewOf(h, restarted);
    for (const id of [resumed, restarted]) await h.sessions.stop(id);

    await h.sessions.resume(resumed, 100, 30);
    await h.sessions.restart(restarted, 100, 30);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(h.control.pending(restarted)).toBe(false);
    expect(h.control.control(restarted).review?.status).not.toBe('pending');
    expect(statusOf(h, restarted)).toBe('idle');
    refuses(() => respond(h, restarted, ACCEPT, closed), 'This review was for an earlier conversation.');
    expect(typedTexts(h)).toEqual([]);

    expect(h.control.pending(resumed)).toBe(true);
    expect(reviewOf(h, resumed)).toMatchObject({ id: kept.id, status: 'pending' });
    expect(statusOf(h, resumed)).toBe('needs-you');
    respond(h, resumed, ACCEPT, kept);
    expect(typedTexts(h)).toEqual(['Changes accepted.']);
  });

  it('a session id the hook reports anew (/clear, /resume) is a new conversation: its pending plan and review close, the title stays, the same id closes nothing', async () => {
    const h = await setup({ shadow: true });
    const planned = await startSpanned(h);
    const reviewed = await startSpanned(h);
    const steady = await startSpanned(h);
    await send(h, planned, 'prompt', { prompt: 'Fix login' });
    await propose(h, planned);
    await propose(h, steady);
    await show(h, reviewed, []);
    for (const id of [planned, reviewed, steady]) await send(h, id, 'turn-end');
    const plan = planOf(h, planned);
    const review = reviewOf(h, reviewed);
    const kept = h.sessions.record(steady)!.engineSessionId!;

    await send(h, steady, 'tool-done', { sessionId: kept });
    await send(h, planned, 'prompt', { prompt: 'hi', sessionId: 'after-clear' });
    await send(h, reviewed, 'tool-done', { sessionId: 'after-resume' });

    expect([planned, reviewed].map((id) => h.control.pending(id))).toEqual([false, false]);
    expect(planOf(h, planned).status).toBe('superseded');
    expect(reviewOf(h, reviewed).status).not.toBe('pending');
    refuses(() => answer(h, planned, plan), 'This plan was for an earlier conversation.');
    refuses(() => respond(h, reviewed, ACCEPT, review), 'This review was for an earlier conversation.');
    expect(typedTexts(h)).toEqual([]);
    expect(h.sessions.record(planned)).toMatchObject({ title: 'Fix login', titleSource: 'prompt', engineSessionId: 'after-clear' });
    expect(h.sessions.record(reviewed)!.engineSessionId).toBe('after-resume');
    expect(h.control.pending(steady)).toBe(true);
    expect(planOf(h, steady).status).toBe('pending');
  });

  it('an answer is stored before it is typed', async () => {
    const h = await setup({ shadow: true });
    const id = await startSpanned(h);
    await show(h, id, []);
    await send(h, id, 'turn-end');
    const review = reviewOf(h, id);

    const failing = vi.spyOn(h.store, 'write').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() => respond(h, id, ACCEPT, review)).toThrow();
    failing.mockRestore();

    expect(typedTexts(h)).toEqual([]);
    expect(reviewOf(h, id)).toMatchObject({ status: 'pending', decidedAt: null });
    expect(h.control.pending(id)).toBe(true);
    respond(h, id, ACCEPT, review);
    expect(typedTexts(h)).toEqual(['Changes accepted.']);
    expect(reviewOf(h, id).status).toBe('accepted');
  });
});
