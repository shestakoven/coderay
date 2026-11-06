import { existsSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { mkdir, rename, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FileDiff } from '@ide/protocol';
import type { SpanBase } from '../../src/board/card-control-store';
import { mergeSpans, recordSpan, spanDiff, spanFiles, type SpanFile } from '../../src/board/review-span';
import type { Workdir } from '../../src/board/workdir';
import { createRun } from '../../src/git/git-run';
import { ShadowRepo } from '../../src/history/shadow';
import { hashOf, isolateGit, makeRepo, put, sh } from '../git/fixture';
import { tempDir } from '../helpers';

isolateGit();

const lines = (...rows: string[]): string => rows.map((row) => `${row}\n`).join('');
const numbered = (count: number, prefix: string): string => lines(...Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`));
// Just over MAX_BLOB_BYTES (5 MiB), so the shadow repo hashes the file but does not store it.
const over = (tag: string): string => `${tag}\n${`${'y'.repeat(99)}\n`.repeat(53_000)}`;

const sorted = (files: SpanFile[]): SpanFile[] => [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
const file = (path: string, op: SpanFile['op'], added: number, removed: number, over: Partial<SpanFile> = {}): SpanFile =>
  ({ path, op, added, removed, binary: false, tooLarge: false, ...over }) as SpanFile;
const want = (...files: SpanFile[]): SpanFile[] => sorted(files);
// Which workdir an entry came from is checked on its own; the other tests compare paths, operations and counts.
type Stamped = SpanFile & { workdir?: string };
const plain = (files: SpanFile[]): SpanFile[] => sorted(files).map((entry) => {
  const { workdir: _from, ...counts } = entry as Stamped;
  return counts;
});
const from = (entry: SpanFile, workdir: string): Stamped => ({ ...entry, workdir });

interface Tree {
  workdir: Workdir;
  start(now?: number): Promise<SpanBase>;
  raw(base: SpanBase): Promise<SpanFile[]>;
  files(base: SpanBase): Promise<SpanFile[]>;
  diff(base: SpanBase, path: string): Promise<FileDiff>;
}

const shadowRepo = (): Promise<ShadowRepo> => ShadowRepo.open(tempDir('span-shadow-'));

function treeAt(root: string, shadow: ShadowRepo, top = root, relation: Workdir['relation'] = 'root'): Tree {
  const workdir: Workdir = { top, relation };
  const run = createRun(top);
  const raw = (base: SpanBase) => spanFiles(run, shadow, base, workdir, root);
  return {
    workdir,
    start: (now = 1) => recordSpan(run, shadow, workdir, root, now),
    raw,
    files: async (base) => plain(await raw(base)),
    diff: (base, path) => spanDiff(run, shadow, base, workdir, root, path),
  };
}

const commitAll = (cwd: string, message: string): void => {
  sh(cwd, 'add', '-A');
  sh(cwd, 'commit', '-q', '-m', message);
};

describe('review span', () => {
  it('a clean start counts an edit and a new file', async () => {
    const root = await makeRepo({
      '.gitignore': '*.log\n',
      'src/a.ts': lines('one', 'two', 'three'),
      'src/b.ts': lines('b1', 'b2'),
      'src/with space é.ts': lines('s1', 's2'),
    });
    const tree = treeAt(root, await shadowRepo());
    const head = sh(root, 'rev-parse', 'HEAD').trim();

    const base = await tree.start(100);
    expect(base).toEqual({ workdir: root, head, dirty: {}, at: 100 });

    const generated = Array.from({ length: 10 }, (_, i) => i + 1);
    await put(root, {
      'src/a.ts': lines('one', 'TWO', 'three', 'four'),
      'src/with space é.ts': lines('s1', 's2', 's3'),
      'src/new.ts': lines('x', 'y', 'z'),
      'docs/deep/note é.md': lines('n1'),
      'debug.log': 'ignored\n',
      ...Object.fromEntries(generated.map((n) => [`gen/f${String(n).padStart(2, '0')}.txt`, numbered(n, 'g')])),
    });
    await rm(join(root, 'src/b.ts'));

    expect(await tree.files(base)).toEqual(want(
      file('src/a.ts', '~', 2, 1),
      file('src/b.ts', '-', 0, 2),
      file('src/with space é.ts', '~', 1, 0),
      file('src/new.ts', '+', 3, 0),
      file('docs/deep/note é.md', '+', 1, 0),
      ...generated.map((n) => file(`gen/f${String(n).padStart(2, '0')}.txt`, '+', n, 0)),
    ));
  });

  it('excludes what was dirty before the span', async () => {
    const root = await makeRepo({
      'src/a.ts': numbered(3, 'a'), 'src/b.ts': numbered(3, 'b'), 'src/c.ts': numbered(2, 'c'),
    });
    const shadow = await shadowRepo();
    const tree = treeAt(root, shadow);
    await put(root, {
      'src/a.ts': numbered(4, 'a'), 'src/u.ts': lines('u1'), 'src/staged.ts': lines('s1', 's2'), 'fresh/deep/u2.ts': lines('u2'),
    });
    await rm(join(root, 'src/c.ts'));
    sh(root, 'add', 'src/staged.ts');

    const base = await tree.start();

    expect(base.dirty).toEqual({
      'src/a.ts': hashOf(root, 'src/a.ts'),
      'src/u.ts': hashOf(root, 'src/u.ts'),
      'src/staged.ts': hashOf(root, 'src/staged.ts'),
      'fresh/deep/u2.ts': hashOf(root, 'fresh/deep/u2.ts'),
      'src/c.ts': null,
    });
    expect((await shadow.read(base.dirty['src/a.ts']!))?.toString()).toBe(numbered(4, 'a'));
    expect(await tree.files(base)).toEqual([]);

    await put(root, { 'src/b.ts': lines('b 1', 'B 2', 'b 3') });
    expect(await tree.files(base)).toEqual([file('src/b.ts', '~', 1, 1)]);
  });

  it('counts a change to a file that was already dirty', async () => {
    const root = await makeRepo({ 'src/a.ts': lines('one', 'two', 'three'), 'src/d.ts': lines('d1', 'd2', 'd3') });
    const tree = treeAt(root, await shadowRepo());
    await put(root, {
      'src/a.ts': lines('one', 'two', 'three', 'four'),
      'src/d.ts': lines('d1', 'd2', 'd3', 'd4'),
      'src/u.ts': lines('x'),
    });

    const base = await tree.start();
    await put(root, { 'src/a.ts': lines('one', 'TWO', 'three', 'four', 'five'), 'src/u.ts': lines('x', 'y', 'z') });
    await rm(join(root, 'src/d.ts'));

    expect(await tree.files(base)).toEqual(want(
      file('src/a.ts', '~', 2, 1),
      file('src/u.ts', '~', 2, 0),
      file('src/d.ts', '-', 0, 4),
    ));
  });

  it('counts commits made in the span', async () => {
    const root = await makeRepo({
      'src/a.ts': lines('one', 'two', 'three'),
      'src/b.ts': lines('b1', 'b2'),
      'src/flip.ts': lines('f1'),
      'src/gone.ts': lines('g1', 'g2'),
    });
    const tree = treeAt(root, await shadowRepo());
    const base = await tree.start();

    await put(root, { 'src/a.ts': lines('one', 'TWO', 'three') });
    commitAll(root, 'step 1');
    await put(root, { 'src/new.ts': lines('n1', 'n2', 'n3'), 'src/flip.ts': lines('f1', 'f2') });
    commitAll(root, 'step 2');
    await put(root, { 'src/flip.ts': lines('f1'), 'src/tmp.ts': lines('t') });
    commitAll(root, 'step 3');
    sh(root, 'rm', '-q', 'src/tmp.ts', 'src/gone.ts');
    sh(root, 'commit', '-q', '-m', 'step 4');
    await put(root, { 'src/a.ts': lines('one', 'TWO', 'three', 'four'), 'src/b.ts': lines('b1', 'b2', 'b3') });

    expect(sh(root, 'rev-parse', 'HEAD').trim()).not.toBe(base.head);
    expect(await tree.files(base)).toEqual(want(
      file('src/a.ts', '~', 2, 1),
      file('src/b.ts', '~', 1, 0),
      file('src/new.ts', '+', 3, 0),
      file('src/gone.ts', '-', 0, 2),
    ));
  });

  it('a reset past the base still counts by content', async () => {
    const root = await makeRepo({ 'src/a.ts': lines('one', 'two'), 'src/b.ts': lines('b1'), 'src/c.ts': lines('c1', 'c2') });
    await put(root, { 'src/a.ts': lines('one', 'two', 'three') });
    commitAll(root, 'second');
    const tree = treeAt(root, await shadowRepo());
    const base = await tree.start();

    await put(root, { 'src/b.ts': lines('b1', 'b2') });
    commitAll(root, 'agent work');
    sh(root, 'reset', '--hard', '-q', 'HEAD~2');
    await put(root, { 'src/c.ts': lines('c1', 'C2', 'c3') });

    expect(sh(root, 'rev-parse', 'HEAD').trim()).not.toBe(base.head);
    expect(await tree.files(base)).toEqual(want(
      file('src/a.ts', '~', 0, 1),
      file('src/c.ts', '~', 2, 1),
    ));
  });

  it('a worktree merged back and removed still shows the merged files in root', async () => {
    const root = await makeRepo({ 'src/a.ts': lines('one', 'two'), 'src/b.ts': lines('b1') });
    const shadow = await shadowRepo();
    const worktree = tempDir('span-wt-');
    sh(root, 'worktree', 'add', '-q', '-b', 'feature', worktree);
    const main = treeAt(root, shadow);
    const side = treeAt(root, shadow, worktree, 'worktree');
    const mainBase = await main.start(1);
    const sideBase = await side.start(2);
    expect(sideBase.workdir).toBe(worktree);

    await put(worktree, { 'src/a.ts': lines('one', 'TWO'), 'src/new.ts': lines('n1', 'n2', 'n3') });
    commitAll(worktree, 'work in the worktree');
    await put(worktree, { 'src/b.ts': lines('b1', 'b2'), 'notes.md': lines('n') });

    const work = want(
      file('src/a.ts', '~', 1, 1),
      file('src/new.ts', '+', 3, 0),
      file('src/b.ts', '~', 1, 0),
      file('notes.md', '+', 1, 0),
    );
    expect(await side.files(sideBase)).toEqual(work);
    expect(await main.files(mainBase)).toEqual([]);

    commitAll(worktree, 'finish');
    sh(root, 'merge', '--no-ff', '-q', '-m', 'merge feature', 'feature');
    sh(root, 'worktree', 'remove', worktree);
    expect(existsSync(worktree)).toBe(false);

    expect(await main.files(mainBase)).toEqual(work);
  });

  it('approval replaces every span', async () => {
    const root = await makeRepo({ 'src/a.ts': lines('a1', 'a2'), 'src/b.ts': lines('b1', 'b2') });
    const shadow = await shadowRepo();
    const worktree = tempDir('span-wt-');
    sh(root, 'worktree', 'add', '-q', '--detach', worktree);
    const trees: Record<string, Tree> = { [root]: treeAt(root, shadow), [worktree]: treeAt(root, shadow, worktree, 'worktree') };
    const review = async (spans: Record<string, SpanBase>): Promise<SpanFile[]> =>
      plain(mergeSpans(await Promise.all(Object.values(spans).map((span) => trees[span.workdir]!.raw(span)))));

    let spans: Record<string, SpanBase> = { [root]: await trees[root]!.start(1) };
    await put(root, { 'src/a.ts': lines('a1', 'A2') });
    spans[worktree] = await trees[worktree]!.start(2);
    expect(await review(spans)).toEqual([file('src/a.ts', '~', 1, 1)]);

    spans = { [root]: await trees[root]!.start(3), [worktree]: await trees[worktree]!.start(3) };
    expect(await review(spans)).toEqual([]);
    await put(worktree, { 'src/b.ts': lines('b1', 'B2') });
    await put(root, { 'src/a.ts': lines('a1', 'A3') });
    expect(await review(spans)).toEqual([file('src/a.ts', '~', 1, 1), file('src/b.ts', '~', 1, 1)]);
  });

  it('a file changed in two spans reports the span with more changed lines', async () => {
    const root = await makeRepo({ 'src/a.ts': lines('one', 'two'), 'src/b.ts': lines('b1') });
    const shadow = await shadowRepo();
    const worktree = tempDir('span-wt-');
    sh(root, 'worktree', 'add', '-q', '--detach', worktree);
    const main = treeAt(root, shadow);
    const side = treeAt(root, shadow, worktree, 'worktree');
    const mainBase = await main.start(1);
    const sideBase = await side.start(2);
    await put(root, { 'src/a.ts': lines('one', 'TWO') });
    await put(worktree, { 'src/a.ts': lines('one', 'TWO', 'three', 'four'), 'src/b.ts': lines('B1') });

    const rootFiles = await main.raw(mainBase);
    const sideFiles = sorted(await side.raw(sideBase));
    expect(rootFiles).toEqual([from(file('src/a.ts', '~', 1, 1), root)]);
    expect(sideFiles).toEqual([from(file('src/a.ts', '~', 3, 1), worktree), from(file('src/b.ts', '~', 1, 1), worktree)]);

    const winner = [from(file('src/a.ts', '~', 3, 1), worktree), from(file('src/b.ts', '~', 1, 1), worktree)];
    expect(sorted(mergeSpans([rootFiles, sideFiles]))).toEqual(winner);
    expect(sorted(mergeSpans([sideFiles, rootFiles]))).toEqual(winner);
  });

  it('a project that is a subfolder of its repo uses root-relative paths', async () => {
    const repo = await makeRepo({
      'app/src/a.ts': lines('a1', 'a2'), 'app/src/b.ts': lines('b1'), 'app/README.md': lines('r1', 'r2'), 'lib/x.ts': lines('x1'),
    });
    const root = join(repo, 'app');
    const tree = treeAt(root, await shadowRepo(), repo);
    await put(repo, { 'app/src/b.ts': lines('b1', 'b2'), 'lib/x.ts': lines('x1', 'x2') });

    const base = await tree.start();
    expect(base.workdir).toBe(repo);
    expect(base.dirty).toEqual({ 'src/b.ts': hashOf(repo, 'app/src/b.ts') });

    await put(repo, {
      'app/src/a.ts': lines('a1', 'A2'), 'app/src/n.ts': lines('n1', 'n2'), 'lib/x.ts': lines('x1', 'x2', 'x3'), 'lib/y.ts': lines('y'),
    });
    await rm(join(root, 'README.md'));

    expect(await tree.files(base)).toEqual(want(
      file('src/a.ts', '~', 1, 1),
      file('src/n.ts', '+', 2, 0),
      file('README.md', '-', 0, 2),
    ));
    expect(await tree.diff(base, 'src/a.ts')).toMatchObject({ added: 1, removed: 1 });
  });

  it('a file over 5 MiB is too large to count', async () => {
    const root = await makeRepo({ 'big.txt': lines('b1'), 'grew.txt': lines('g1'), 'same-big.txt': lines('s1') });
    const tree = treeAt(root, await shadowRepo());
    await put(root, { 'big.txt': over('before'), 'grew.txt': lines('g1', 'g2'), 'same-big.txt': over('same') });

    const base = await tree.start();
    await put(root, { 'big.txt': over('during'), 'grew.txt': over('grown') });

    expect(await tree.files(base)).toEqual(want(
      file('big.txt', '~', 0, 0, { tooLarge: true }),
      file('grew.txt', '~', 0, 0, { tooLarge: true }),
    ));
    expect(await tree.diff(base, 'big.txt')).toMatchObject({ missing: true, added: 0, removed: 0, hunks: [] });
  });

  it('spanDiff returns hunks against the span base', async () => {
    const root = await makeRepo({
      'src/a.ts': lines('one', 'two', 'three', 'four', 'five'), 'src/d.ts': lines('d1', 'd2'), 'src/same.ts': lines('s'),
    });
    const tree = treeAt(root, await shadowRepo());
    await put(root, { 'src/d.ts': lines('d1', 'd2', 'd3') });
    const base = await tree.start();

    await put(root, { 'src/a.ts': lines('one', 'TWO', 'three', 'four', 'five') });
    commitAll(root, 'agent step');
    await put(root, {
      'src/a.ts': lines('one', 'TWO', 'three', 'four', 'FIVE'), 'src/d.ts': lines('d1', 'D2', 'd3'), 'src/new.ts': lines('n1', 'n2'),
    });

    expect(await tree.diff(base, 'src/a.ts')).toEqual({
      binary: false, truncated: false, missing: false, added: 2, removed: 2,
      hunks: [{
        oldStart: 1, oldLines: 5, newStart: 1, newLines: 5,
        lines: [
          { op: 'context', text: 'one' }, { op: 'del', text: 'two' }, { op: 'add', text: 'TWO' },
          { op: 'context', text: 'three' }, { op: 'context', text: 'four' }, { op: 'del', text: 'five' }, { op: 'add', text: 'FIVE' },
        ],
      }],
    });
    expect(await tree.diff(base, 'src/d.ts')).toEqual({
      binary: false, truncated: false, missing: false, added: 1, removed: 1,
      hunks: [{
        oldStart: 1, oldLines: 3, newStart: 1, newLines: 3,
        lines: [{ op: 'context', text: 'd1' }, { op: 'del', text: 'd2' }, { op: 'add', text: 'D2' }, { op: 'context', text: 'd3' }],
      }],
    });
    expect(await tree.diff(base, 'src/new.ts')).toEqual({
      binary: false, truncated: false, missing: false, added: 2, removed: 0,
      hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: [{ op: 'add', text: 'n1' }, { op: 'add', text: 'n2' }] }],
    });
    expect(await tree.diff(base, 'src/same.ts')).toEqual({ binary: false, truncated: false, missing: false, added: 0, removed: 0, hunks: [] });
  });

  it('a file dirty at the start whose folder became a link to a place outside is not read through the link', async () => {
    const root = await makeRepo({ 'lib/a.ts': lines('one', 'two'), 'keep.ts': lines('k') });
    const shadow = await shadowRepo();
    const tree = treeAt(root, shadow);
    await put(root, { 'lib/a.ts': lines('one', 'two', 'three') });
    const base = await tree.start();
    const outside = tempDir('span-outside-');
    await put(outside, { 'a.ts': numbered(7, 'TOPSECRET') });
    await rm(join(root, 'lib'), { recursive: true });
    await symlink(outside, join(root, 'lib'));

    const entries = await tree.raw(base);
    const diff = await tree.diff(base, 'lib/a.ts');

    expect(entries.find((entry) => entry.path === 'lib/a.ts')?.added ?? 0).toBe(0);
    expect(JSON.stringify(diff)).not.toContain('TOPSECRET');
    expect((await shadow.diff(null, hashOf(outside, 'a.ts'))).missing).toBe(true);
  });

  it('a binary file is flagged with no line counts', async () => {
    const binary = (tag: number): Buffer => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, tag, 0, 1, 2, 3]);
    const root = await makeRepo({ 'a.txt': lines('a') });
    await put(root, { 'img/tracked.bin': binary(1), 'img/dirty.bin': binary(2) });
    commitAll(root, 'assets');
    const tree = treeAt(root, await shadowRepo());
    await put(root, { 'img/dirty.bin': binary(3) });

    const base = await tree.start();
    await put(root, { 'img/tracked.bin': binary(4), 'img/dirty.bin': binary(5), 'img/new.bin': binary(6) });

    expect(await tree.files(base)).toEqual(want(
      file('img/tracked.bin', '~', 0, 0, { binary: true }),
      file('img/dirty.bin', '~', 0, 0, { binary: true }),
      file('img/new.bin', '+', 0, 0, { binary: true }),
    ));
    for (const path of ['img/tracked.bin', 'img/dirty.bin', 'img/new.bin']) {
      expect(await tree.diff(base, path)).toMatchObject({ binary: true, added: 0, removed: 0, hunks: [] });
    }
  });

  it('a rename counts as a delete and an add', async () => {
    const root = await makeRepo({ 'src/old.ts': numbered(5, 'o'), 'src/plain.ts': numbered(4, 'p'), 'src/keep.ts': lines('k') });
    const tree = treeAt(root, await shadowRepo());
    const base = await tree.start();

    sh(root, 'mv', 'src/old.ts', 'src/renamed.ts');
    await mkdir(join(root, 'src/moved'));
    await rename(join(root, 'src/plain.ts'), join(root, 'src/moved/plain.ts'));

    expect(await tree.files(base)).toEqual(want(
      file('src/old.ts', '-', 0, 5),
      file('src/renamed.ts', '+', 5, 0),
      file('src/plain.ts', '-', 0, 4),
      file('src/moved/plain.ts', '+', 4, 0),
    ));
  });

  it('a repository with no commit has no head and counts every file as added', async () => {
    const root = await makeRepo({}, false);
    const tree = treeAt(root, await shadowRepo());

    const base = await tree.start(7);
    expect(base).toEqual({ workdir: root, head: null, dirty: {}, at: 7 });

    await put(root, { 'src/a.ts': numbered(2, 'a'), 'src/b.ts': numbered(3, 'b') });
    sh(root, 'add', 'src/a.ts');

    expect(await tree.files(base)).toEqual(want(file('src/a.ts', '+', 2, 0), file('src/b.ts', '+', 3, 0)));
  });

  it('never writes the owner\'s index', async () => {
    const root = await makeRepo({ 'src/a.ts': numbered(3, 'a'), 'src/b.ts': numbered(2, 'b'), 'src/t.ts': lines('t') });
    const tree = treeAt(root, await shadowRepo());
    await put(root, { 'src/a.ts': numbered(4, 'a'), 'src/owner-new.ts': lines('o') });
    // Same content, older mtime: the index entry is stale, which is what makes `git diff <commit>` rewrite the index.
    utimesSync(join(root, 'src/t.ts'), 1_000_000_000, 1_000_000_000);
    const index = join(root, '.git', 'index');
    const stamp = () => ({ bytes: readFileSync(index), mtime: statSync(index, { bigint: true }).mtimeNs });
    const before = stamp();

    const base = await tree.start();
    await put(root, { 'src/b.ts': numbered(3, 'b'), 'src/agent-new.ts': lines('x', 'y') });
    const counted = await tree.files(base);
    await tree.diff(base, 'src/b.ts');
    await tree.diff(base, 'src/agent-new.ts');

    const after = stamp();
    expect(after.bytes.equals(before.bytes)).toBe(true);
    expect(after.mtime).toBe(before.mtime);
    expect(counted).toEqual(want(file('src/b.ts', '~', 1, 0), file('src/agent-new.ts', '+', 2, 0)));
    expect(sh(root, 'status', '--porcelain')).toBe(' M src/a.ts\n M src/b.ts\n?? src/agent-new.ts\n?? src/owner-new.ts\n');
  });

  it('a same-size edit in the second the index was written is still counted', async () => {
    const root = await makeRepo({ 'src/a.ts': lines('one', 'two'), 'src/b.ts': lines('b1') });
    // Only mtime and size decide whether git trusts an entry; the index and the files are dated to one second by hand.
    sh(root, 'config', 'core.checkStat', 'minimal');
    const second = 1_700_000_000;
    for (const rel of ['src/a.ts', 'src/b.ts']) utimesSync(join(root, rel), second, second);
    sh(root, 'update-index', '--refresh');
    utimesSync(join(root, '.git', 'index'), second, second);
    const tree = treeAt(root, await shadowRepo());
    const base = await tree.start();

    await put(root, { 'src/a.ts': lines('ONE', 'two') });
    utimesSync(join(root, 'src/a.ts'), second, second);

    expect(await tree.files(base)).toEqual([file('src/a.ts', '~', 1, 1)]);
    expect(await tree.diff(base, 'src/a.ts')).toMatchObject({ added: 1, removed: 1 });
  });
});

describe('mergeSpans', () => {
  it('keeps the larger entry of a path two workdirs changed', () => {
    const small = file('src/a.ts', '~', 1, 1);
    const large = file('src/a.ts', '~', 4, 2);
    const onlyFirst = file('src/b.ts', '+', 5, 0);
    const onlySecond = file('src/c.ts', '-', 0, 1);

    const merged = want(large, onlyFirst, onlySecond);
    expect(plain(mergeSpans([[small, onlyFirst], [large, onlySecond]]))).toEqual(merged);
    expect(plain(mergeSpans([[large, onlySecond], [small, onlyFirst]]))).toEqual(merged);
    expect(mergeSpans([[onlyFirst]])).toEqual([onlyFirst]);
    expect(mergeSpans([])).toEqual([]);
  });
});
