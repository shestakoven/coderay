import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toRootRelative, workdirOf, worktreeOutside } from '../../src/board/workdir';
import { createRun, GitError } from '../../src/git/git-run';
import { isolateGit, makeRepo, sh } from '../git/fixture';
import { tempDir } from '../helpers';

isolateGit();

describe('workdir', () => {
  it('a subfolder of the root is the root', async () => {
    const root = await makeRepo({ 'packages/core/a.ts': 'a' });
    expect(await workdirOf(root, join(root, 'packages/core'))).toEqual({ top: root, relation: 'root' });
    expect(worktreeOutside({ top: root, relation: 'root' }, root)).toBe(false);
  });

  it('a linked worktree is a worktree', async () => {
    const root = await makeRepo({ 'a.ts': 'a' });
    const outside = tempDir('wt-outside-');
    sh(root, 'worktree', 'add', '--detach', outside);
    const inside = join(root, '.worktrees', 'in');
    sh(root, 'worktree', 'add', '--detach', inside);

    const away = await workdirOf(root, outside);
    expect(away).toEqual({ top: outside, relation: 'worktree' });
    expect(worktreeOutside(away!, root)).toBe(true);

    const near = await workdirOf(root, inside);
    expect(near).toEqual({ top: inside, relation: 'worktree' });
    expect(worktreeOutside(near!, root)).toBe(false);
  });

  it('another repo is ignored', async () => {
    const root = await makeRepo({ 'a.ts': 'a' });
    const sibling = await makeRepo({ 'b.ts': 'b' });
    const nested = join(root, 'vendor', 'lib');
    mkdirSync(nested, { recursive: true });
    sh(nested, 'init', '-q', '-b', 'main');

    expect(await workdirOf(root, sibling)).toBeNull();
    expect(await workdirOf(root, nested)).toBeNull();
  });

  it('no git is gitless', async () => {
    const root = tempDir('no-git-');
    mkdirSync(join(root, 'src'));
    expect(await workdirOf(root, join(root, 'src'))).toEqual({ top: root, relation: 'gitless' });
    expect(await workdirOf(root, tempDir('no-git-elsewhere-'))).toBeNull();
  });

  it('a git failure other than not a git repository gives null', async () => {
    const root = tempDir('no-git-');
    const sub = join(root, 'sub');
    mkdirSync(sub);
    const broken = () => Promise.reject(new GitError('fatal: detected dubious ownership in repository', 128));
    const failAt = (where: string) => (dir: string) => (dir === where ? broken : createRun(dir));

    expect(await workdirOf(root, sub, failAt(sub))).toBeNull();
    expect(await workdirOf(root, sub, failAt(root))).toBeNull();
  });

  it('toRootRelative strips the project prefix', async () => {
    const repo = await makeRepo({ 'app/src/a.ts': 'a', 'lib/x.ts': 'x' });
    const root = join(repo, 'app');
    const workdir = await workdirOf(root, join(root, 'src'));
    expect(workdir).toEqual({ top: repo, relation: 'root' });
    expect(worktreeOutside(workdir!, root)).toBe(false);

    expect(toRootRelative(workdir!, root, 'app/src/a.ts')).toBe('src/a.ts');
    expect(toRootRelative(workdir!, root, 'lib/x.ts')).toBeNull();
  });
});
