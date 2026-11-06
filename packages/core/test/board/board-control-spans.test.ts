import { utimesSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardEngine } from '@ide/protocol';
import { BoardControl } from '../../src/board/board-control';
import { BoardSessions } from '../../src/board/board-sessions';
import { BoardStore } from '../../src/board/board-store';
import type { CardCommands } from '../../src/board/card-launch';
import { CardControlStore } from '../../src/board/card-control-store';
import type { BoardEvent, StatusSignal } from '../../src/board/card-status';
import { LaunchSettingsStore } from '../../src/board/launch-settings';
import type { SpanFile } from '../../src/board/review-span';
import { ShadowRepo } from '../../src/history/shadow';
import type { TerminalService } from '../../src/terminal/terminal-service';
import { hashOf, isolateGit, makeRepo, put, sh } from '../git/fixture';
import { tempDir } from '../helpers';

isolateGit();

const COMMANDS: CardCommands = {
  claude: { command: '/fake/claude', args: [] },
  codex: { command: '/fake/codex', args: [] },
  opencode: { command: '/fake/opencode', args: [] },
  shell: '/bin/sh',
};

const FILES = {
  'src/a.ts': "import { b } from './b';\nexport const a = b;\n",
  'src/b.ts': 'export const b = 1;\n',
  'src/c.ts': 'export const c = 1;\n',
};

const PLAN = {
  title: 'Touch a',
  summary: 'Change a, read b.',
  parts: [{ path: 'src/a.ts', role: 'changes', kind: 'change' }, { path: 'src/b.ts', role: 'read', kind: 'read' }],
  links: [],
};

interface Rig {
  sessions: BoardSessions;
  control: BoardControl;
  store: CardControlStore;
  clock: { now: number };
  columnId: string;
  root: string;
  home: string;
  shadow: ShadowRepo;
}

// `home` and `shadow` are passed to start the same core again over the files it left.
async function rig(options: { root?: string; home?: string; shadow?: ShadowRepo } = {}): Promise<Rig> {
  const root = options.root ?? (await makeRepo(FILES));
  const home = options.home ?? tempDir('ide-span-home-');
  const shadow = options.shadow ?? (await ShadowRepo.open(tempDir('ide-span-shadow-')));
  const terminals = { open: vi.fn(), input: vi.fn(), close: vi.fn(async () => {}) } as unknown as TerminalService;
  const board = new BoardStore({ path: join(home, 'board.json') });
  const store = new CardControlStore({ path: join(home, 'board-control.json') });
  const clock = { now: 1_000 };
  let control!: BoardControl;
  const sessions = new BoardSessions({
    root, store: board, settings: new LaunchSettingsStore({ home, root }), terminals, accounts: {}, commands: COMMANDS, runDir: join(home, 'run'),
    hookTarget: { url: 'http://127.0.0.1:1/board-event', secret: 'secret' }, findSessionId: async () => null, branchOf: async () => 'main',
    mcpUrl: () => 'http://127.0.0.1:4321/board-mcp', control: (cardId) => control.control(cardId), pending: (cardId) => control.pending(cardId),
  });
  control = new BoardControl({
    root, store, sessions, indexed: () => new Set(Object.keys(FILES)), edges: () => [], indexReady: () => true, now: () => clock.now,
    shadow: () => Promise.resolve(shadow),
  });
  return { sessions, control, store, clock, columnId: board.read().columns[0]!.id, root, home, shadow };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(0);
}

// Returns once the span at the launch is taken, so the edits a test makes next are the agent's.
async function startCard(h: Rig, engine: CardEngine = 'claude'): Promise<string> {
  const id = await h.sessions.start(h.columnId, { engine, accountId: null, model: null }, 100, 30);
  h.sessions.connected(id);
  await h.control.changedFiles(id);
  return id;
}

async function send(h: Rig, cardId: string, signal: StatusSignal, extra: Partial<BoardEvent> = {}): Promise<void> {
  h.sessions.event({ cardId, signal, ...extra });
  await settle();
}

const spansOf = (h: Rig, id: string) => h.store.read(id).spans;
const file = (path: string, op: SpanFile['op'], added: number, removed: number): SpanFile => ({ path, op, added, removed, binary: false, tooLarge: false });
const headOf = (cwd: string): string => sh(cwd, 'rev-parse', 'HEAD').trim();
const byPath = (files: SpanFile[]): SpanFile[] => [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

// The card's agent moves into a linked worktree and the hook reports it.
async function moveTo(h: Rig, id: string, top: string, signal: StatusSignal = 'tool-done', cwd = top): Promise<void> {
  await send(h, id, signal, { cwd });
  await vi.waitFor(() => expect(h.sessions.record(id)?.workTop).toBe(top), { timeout: 5000 });
}

function newWorktree(root: string, flags: string[], from?: string): string {
  const top = tempDir('ide-span-tree-');
  sh(root, 'worktree', 'add', '-q', ...flags, top, ...(from === undefined ? [] : [from]));
  return top;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('BoardControl spans', () => {
  it('a span is recorded at the card\'s first launch', async () => {
    const h = await rig();
    await put(h.root, { 'src/b.ts': 'export const b = 2;\n', 'src/scratch.ts': 'draft\n' });
    h.clock.now = 7_000;
    const head = headOf(h.root);

    const id = await startCard(h);
    await h.control.changedFiles(id);

    expect(spansOf(h, id)).toEqual({
      [h.root]: { workdir: h.root, head, dirty: { 'src/b.ts': hashOf(h.root, 'src/b.ts'), 'src/scratch.ts': hashOf(h.root, 'src/scratch.ts') }, at: 7_000 },
    });
    expect(await h.control.changedFiles(id)).toEqual([]);

    await put(h.root, { 'src/a.ts': "import { b } from './b';\nexport const a = b;\nexport const more = 1;\n" });
    expect(await h.control.changedFiles(id)).toEqual([file('src/a.ts', '~', 1, 0)]);

    h.clock.now = 9_000;
    await h.sessions.stop(id);
    await h.sessions.restart(id, 100, 30);
    h.sessions.connected(id);
    await h.control.changedFiles(id);
    expect(spansOf(h, id)[h.root]!.at).toBe(7_000);
    expect(await h.control.changedFiles(id)).toEqual([file('src/a.ts', '~', 1, 0)]);
  });

  it('approval replaces every span', async () => {
    const h = await rig();
    const id = await startCard(h);
    await put(h.root, { 'src/c.ts': 'export const c = 2;\n' });
    const tree = newWorktree(h.root, ['--detach']);
    h.clock.now = 3_000;
    await moveTo(h, id, tree);
    await h.control.changedFiles(id);
    expect(Object.keys(spansOf(h, id)).sort()).toEqual([h.root, tree].sort());
    expect(await h.control.changedFiles(id)).toEqual([file('src/c.ts', '~', 1, 1)]);

    await h.control.toolsFor(id).propose(PLAN);
    await send(h, id, 'turn-end');
    h.clock.now = 5_000;
    const plan = h.control.control(id).plan!;
    h.control.answerPlan(id, plan.id, plan.revision, { kind: 'approve', notes: [] });
    await settle();

    expect(await h.control.changedFiles(id)).toEqual([]);
    expect(Object.keys(spansOf(h, id))).toEqual([tree]);
    expect(spansOf(h, id)[tree]).toMatchObject({ workdir: tree, head: headOf(tree), dirty: {}, at: 5_000 });

    await put(tree, { 'src/b.ts': 'export const b = 5;\n' });
    expect(await h.control.changedFiles(id)).toEqual([file('src/b.ts', '~', 1, 1)]);
  });

  it('a workdir the agent returns to keeps its first span', async () => {
    const h = await rig();
    h.clock.now = 1_500;
    const id = await startCard(h);
    await put(h.root, { 'src/c.ts': 'export const c = 2;\n' });
    const tree = newWorktree(h.root, ['--detach']);
    h.clock.now = 3_000;
    await moveTo(h, id, tree);
    await put(tree, { 'src/b.ts': 'export const b = 3;\n' });

    h.clock.now = 8_000;
    await moveTo(h, id, h.root);
    await moveTo(h, id, tree, 'tool-done', join(tree, 'src'));
    await h.control.changedFiles(id);

    expect(Object.values(spansOf(h, id)).map((span) => [span.workdir, span.at]).sort()).toEqual([[h.root, 1_500], [tree, 3_000]].sort());
    expect(byPath(await h.control.changedFiles(id))).toEqual([file('src/b.ts', '~', 1, 1), file('src/c.ts', '~', 1, 1)]);
  });

  it('a hand-typed answer also starts a fresh span', async () => {
    const h = await rig();
    const id = await startCard(h);
    await put(h.root, { 'src/a.ts': "import { b } from './b';\nexport const a = b + 1;\n" });
    await h.control.toolsFor(id).propose(PLAN);
    await send(h, id, 'turn-end');
    expect(await h.control.changedFiles(id)).toEqual([file('src/a.ts', '~', 1, 1)]);
    h.clock.now = 6_000;

    await send(h, id, 'prompt', { prompt: 'Looks fine, go ahead' });

    expect(h.control.control(id).plan).toMatchObject({ status: 'answered', decidedAt: 6_000 });
    expect(await h.control.changedFiles(id)).toEqual([]);
    expect(spansOf(h, id)[h.root]).toMatchObject({ at: 6_000, dirty: { 'src/a.ts': hashOf(h.root, 'src/a.ts') } });

    await put(h.root, { 'src/b.ts': 'export const b = 9;\n' });
    expect(await h.control.changedFiles(id)).toEqual([file('src/b.ts', '~', 1, 1)]);
  });

  it('spans persist across a BoardControl re-create from the store', async () => {
    const first = await rig();
    await put(first.root, { 'src/scratch.ts': 'draft\n' });
    const id = await startCard(first);
    await put(first.root, { 'src/a.ts': "import { b } from './b';\nexport const a = b;\nexport const more = 1;\n", 'src/scratch.ts': 'draft\nmore\n' });
    const expected = [file('src/a.ts', '~', 1, 0), file('src/scratch.ts', '~', 1, 0)];
    expect(byPath(await first.control.changedFiles(id))).toEqual(expected);

    const again = await rig({ root: first.root, home: first.home, shadow: first.shadow });

    expect(spansOf(again, id)).toEqual(spansOf(first, id));
    expect(byPath(await again.control.changedFiles(id))).toEqual(expected);
  });

  it('a worktree first seen after the span started uses the span\'s root head as its base', async () => {
    const h = await rig();
    const id = await startCard(h, 'codex');
    await h.control.changedFiles(id);
    const rootHead = spansOf(h, id)[h.root]!.head;

    const tree = newWorktree(h.root, ['-b', 'feature']);
    await put(tree, { 'src/a.ts': "import { b } from './b';\nexport const a = b + 1;\n", 'src/new.ts': 'one\ntwo\nthree\n' });
    sh(tree, 'add', '-A');
    sh(tree, 'commit', '-q', '-m', 'first step');
    await put(tree, { 'src/b.ts': 'export const b = 2;\nexport const b2 = 3;\n', 'notes.md': 'todo\n' });
    h.clock.now = 4_000;
    expect(headOf(tree)).not.toBe(rootHead);

    await moveTo(h, id, tree, 'turn-end');
    await h.control.changedFiles(id);

    expect(spansOf(h, id)[tree]).toEqual({ workdir: tree, head: rootHead, dirty: {}, at: 4_000 });
    expect(byPath(await h.control.changedFiles(id))).toEqual([
      file('notes.md', '+', 1, 0),
      file('src/a.ts', '~', 1, 1),
      file('src/b.ts', '~', 2, 1),
      file('src/new.ts', '+', 3, 0),
    ]);
  });

  it('a span whose workdir is gone is skipped and its merged files show in the root span', async () => {
    const h = await rig();
    const id = await startCard(h);
    const tree = newWorktree(h.root, ['-b', 'feature']);
    await moveTo(h, id, tree);
    await put(tree, { 'src/a.ts': "import { b } from './b';\nexport const a = 3;\n", 'src/new.ts': 'one\ntwo\n' });
    sh(tree, 'add', '-A');
    sh(tree, 'commit', '-q', '-m', 'work in the worktree');
    expect(byPath(await h.control.changedFiles(id))).toEqual([file('src/a.ts', '~', 1, 1), file('src/new.ts', '+', 2, 0)]);

    sh(h.root, 'merge', '--no-ff', '-q', '-m', 'merge feature', 'feature');
    sh(h.root, 'worktree', 'remove', tree);

    expect(Object.keys(spansOf(h, id))).toHaveLength(2);
    expect(byPath(await h.control.changedFiles(id))).toEqual([file('src/a.ts', '~', 1, 1), file('src/new.ts', '+', 2, 0)]);
  });

  it('a worktree that already existed takes its own head and dirty files at first sight', async () => {
    const root = await makeRepo(FILES);
    const tree = newWorktree(root, ['-b', 'feature']);
    await put(tree, { 'src/c.ts': 'export const c = 7;\n' });
    sh(tree, 'add', '-A');
    sh(tree, 'commit', '-q', '-m', 'earlier work');
    await put(tree, { 'src/b.ts': 'export const b = 4;\n', 'notes.md': 'todo\n' });
    const startedAt = 2_000_000_000_000;
    const adminDir = sh(tree, 'rev-parse', '--absolute-git-dir').trim();
    utimesSync(adminDir, startedAt / 1000 - 3600, startedAt / 1000 - 3600);
    const h = await rig({ root });
    h.clock.now = startedAt;
    const id = await startCard(h, 'codex');
    expect(headOf(tree)).not.toBe(spansOf(h, id)[root]!.head);

    h.clock.now = startedAt + 60_000;
    await moveTo(h, id, tree, 'turn-end');
    await h.control.changedFiles(id);

    expect(spansOf(h, id)[tree]).toEqual({
      workdir: tree, head: headOf(tree), dirty: { 'src/b.ts': hashOf(tree, 'src/b.ts'), 'notes.md': hashOf(tree, 'notes.md') }, at: startedAt + 60_000,
    });
    expect(await h.control.changedFiles(id)).toEqual([]);

    await put(tree, { 'src/a.ts': "import { b } from './b';\nexport const a = 2;\n", 'src/b.ts': 'export const b = 5;\n' });
    expect(byPath(await h.control.changedFiles(id))).toEqual([file('src/a.ts', '~', 1, 1), file('src/b.ts', '~', 1, 1)]);
  });

  it('a worktree that does not descend from the span\'s root head keeps its own base', async () => {
    const root = await makeRepo(FILES);
    const older = headOf(root);
    await put(root, { 'src/c.ts': 'export const c = 5;\n' });
    sh(root, 'add', '-A');
    sh(root, 'commit', '-q', '-m', 'later');
    const h = await rig({ root });
    const id = await startCard(h, 'codex');
    await h.control.changedFiles(id);
    expect(spansOf(h, id)[root]!.head).toBe(headOf(root));

    const tree = newWorktree(root, ['--detach'], older);
    await put(tree, { 'src/a.ts': "import { b } from './b';\nexport const a = 0;\n" });
    h.clock.now = 4_000;

    await moveTo(h, id, tree, 'turn-end');
    await h.control.changedFiles(id);

    expect(spansOf(h, id)[tree]).toEqual({ workdir: tree, head: older, dirty: { 'src/a.ts': hashOf(tree, 'src/a.ts') }, at: 4_000 });
    expect(await h.control.changedFiles(id)).toEqual([]);

    await put(tree, { 'src/a.ts': "import { b } from './b';\nexport const a = 1;\n", 'src/b.ts': 'export const b = 2;\n' });
    expect(byPath(await h.control.changedFiles(id))).toEqual([file('src/a.ts', '~', 1, 1), file('src/b.ts', '~', 1, 1)]);
  });
});
