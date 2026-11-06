import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { editedSince, fingerprint } from '../../src/board/dirty-fingerprint';
import { createRun, type GitRun } from '../../src/git/git-run';
import { hashOf, isolateGit, makeRepo, put, sh } from '../git/fixture';

isolateGit();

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
});
