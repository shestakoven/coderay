import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { createRun, GitError, type GitRun } from '../git/git-run';
import { projectPrefix } from '../gate/worktrees';

/** Where a card's agent works: the repository top level (the root when gitless) and how it relates to the project root. */
export interface Workdir {
  top: string;
  relation: 'root' | 'worktree' | 'gitless';
}

type RepoAt = { top: string; common: string } | 'none' | 'unknown';

const REV_PARSE = ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'];

function realOr(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function repoAt(dir: string, run: (cwd: string) => GitRun): Promise<RepoAt> {
  try {
    const [top, common] = (await run(dir)(REV_PARSE, { readOnly: true })).split('\n');
    if (!top?.trim() || !common?.trim()) return 'unknown';
    return { top: realOr(top.trim()), common: realOr(common.trim()) };
  } catch (error) {
    return error instanceof GitError && /not a git repository/i.test(error.message) ? 'none' : 'unknown';
  }
}

/** The workdir of a card whose agent is in `cwd`; null when cwd is in another repository or git cannot tell, so the caller keeps the previous one. */
export async function workdirOf(root: string, cwd: string, run: (cwd: string) => GitRun = createRun): Promise<Workdir | null> {
  const here = realOr(cwd);
  const [own, theirs] = await Promise.all([repoAt(root, run), repoAt(here, run)]);
  if (own === 'unknown' || theirs === 'unknown') return null;
  if (own === 'none') return theirs === 'none' && within(root, here) ? { top: root, relation: 'gitless' } : null;
  if (theirs === 'none' || theirs.common !== own.common) return null;
  return theirs.top === own.top ? { top: own.top, relation: 'root' } : { top: theirs.top, relation: 'worktree' };
}

export function worktreeOutside(workdir: Workdir, root: string): boolean {
  return workdir.relation === 'worktree' && !within(root, workdir.top);
}

/** A path relative to the workdir top as a path relative to the project root; null outside the project. */
export function toRootRelative(workdir: Workdir, root: string, path: string): string | null {
  const prefix = workdir.relation === 'gitless' ? '' : projectPrefix(root);
  if (prefix === '') return path === '' ? null : path;
  return path.startsWith(prefix) && path.length > prefix.length ? path.slice(prefix.length) : null;
}
