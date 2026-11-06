import { existsSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { editedSince, fingerprint } from '../../src/board/dirty-fingerprint';
import { createRun, type GitRun } from '../../src/git/git-run';
import { hashOf, isolateGit, makeRepo, put, sh } from '../git/fixture';
import { tempDir } from '../helpers';

isolateGit();

const LONG_AGO = new Date('2020-01-01T00:00:00Z');
const rawHash = (root: string, rel: string): string => sh(root, 'hash-object', '--no-filters', rel).trim();

// The files are committed with old modification times so git does not treat them as racy and compare their content (running the filter) on every status.
async function filtered(clean: string, required: boolean): Promise<string> {
  const root = await makeRepo({}, false);
  const files = { '.gitattributes': '*.txt filter=f\n', 'a.txt': '1\n', 'b.txt': '1\n' };
  await put(root, files);
  for (const name of Object.keys(files)) utimesSync(join(root, name), LONG_AGO, LONG_AGO);
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', 'init');
  sh(root, 'config', 'filter.f.clean', clean);
  sh(root, 'config', 'filter.f.required', String(required));
  return root;
}

describe('dirty fingerprint', () => {
  it('edited files are the changed, new, gone and committed ones', async () => {
    const root = await makeRepo({ 'again.ts': '1', 'gone.ts': '1', 'same.ts': '1', 'fresh.ts': '1', 'removed.ts': '1', 'committed.ts': '1' });
    const run = createRun(root);
    const head = sh(root, 'rev-parse', 'HEAD').trim();
    await put(root, { 'again.ts': '2', 'gone.ts': '2', 'same.ts': '2', 'new/deep/before.ts': 'b' });
    rmSync(join(root, 'removed.ts'));

    const before = await fingerprint(run);
    expect(before).toEqual({
      head,
      files: {
        'again.ts': hashOf(root, 'again.ts'),
        'gone.ts': hashOf(root, 'gone.ts'),
        'same.ts': hashOf(root, 'same.ts'),
        'new/deep/before.ts': hashOf(root, 'new/deep/before.ts'),
        'removed.ts': '',
      },
    });

    await put(root, { 'again.ts': '3', 'fresh.ts': '2', 'new/deep/after.ts': 'a' });
    sh(root, 'checkout', '--', 'gone.ts');
    writeFileSync(join(root, 'committed.ts'), '2');
    sh(root, 'commit', '-q', '-m', 'agent commit', '--', 'committed.ts');
    const now = await fingerprint(run);

    expect(now.head).not.toBe(head);
    expect(editedSince(before, now, ['committed.ts'])).toEqual(['again.ts', 'committed.ts', 'fresh.ts', 'gone.ts', 'new/deep/after.ts']);
    expect(editedSince(before, now, ['z.ts', 'again.ts', 'a.ts'])).toEqual(['a.ts', 'again.ts', 'fresh.ts', 'gone.ts', 'new/deep/after.ts', 'z.ts']);
    expect(editedSince(before, before, [])).toEqual([]);
  });

  it('hashes every dirty file in one git call', async () => {
    const root = await makeRepo({ 'a.ts': '1', 'b.ts': '1' });
    await put(root, { 'a.ts': '2', 'b.ts': '2', 'c.ts': '3' });
    const inner = createRun(root);
    const run = vi.fn<GitRun>((args, options) => inner(args, options));

    const { files } = await fingerprint(run);

    expect(Object.keys(files).sort()).toEqual(['a.ts', 'b.ts', 'c.ts']);
    const hashing = run.mock.calls.filter(([args]) => args.includes('hash-object'));
    expect(hashing).toHaveLength(1);
    expect(hashing[0]![0]).toContain('--stdin-paths');
    for (const path of ['a.ts', 'b.ts', 'c.ts']) expect(hashing[0]![1]?.input).toContain(path);
  });

  it('a repository with no commit has no head', async () => {
    const root = await makeRepo({ 'a.ts': 'a' }, false);
    expect(await fingerprint(createRun(root))).toEqual({ head: null, files: { 'a.ts': hashOf(root, 'a.ts') } });
  });

  it('a required filter that cannot run does not stop it, and sees a content change', async () => {
    const root = await filtered('definitely-missing-clean-command', true);
    const run = createRun(root);
    await put(root, { 'a.txt': '22\n', 'c.txt': '3\n' });

    const before = await fingerprint(run);
    expect(before.files).toEqual({ 'a.txt': rawHash(root, 'a.txt'), 'c.txt': rawHash(root, 'c.txt') });

    await put(root, { 'a.txt': '333\n' });
    expect(editedSince(before, await fingerprint(run), [])).toEqual(['a.txt']);
  });

  it('never runs the clean filters of the repository', async () => {
    const marker = join(tempDir('filter-marker-'), 'ran');
    const root = await filtered(`echo ran >> '${marker}'; cat`, false);
    sh(root, 'hash-object', 'a.txt');
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    await put(root, { 'a.txt': '22\n', 'c.txt': '3\n' });

    const { files } = await fingerprint(createRun(root));

    expect(files).toEqual({ 'a.txt': rawHash(root, 'a.txt'), 'c.txt': rawHash(root, 'c.txt') });
    expect(existsSync(marker)).toBe(false);
  });

  it('a path that is no longer a file is gone', async () => {
    const root = await makeRepo({ 'd/f.ts': '1', 'g.ts': '1', 'l.ts': '1' });
    rmSync(join(root, 'd'), { recursive: true });
    rmSync(join(root, 'g.ts'));
    rmSync(join(root, 'l.ts'));
    await put(root, { d: 'x', 'g.ts/x.ts': 'y' });
    symlinkSync('l.ts', join(root, 'l.ts'));

    const { files } = await fingerprint(createRun(root));

    expect(files).toEqual({ 'd/f.ts': '', d: hashOf(root, 'd'), 'g.ts': '', 'g.ts/x.ts': hashOf(root, 'g.ts/x.ts'), 'l.ts': '' });
  });
});
