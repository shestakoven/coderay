import { constants } from 'node:fs';
import { copyFile, mkdtemp, realpath, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { FileDiff } from '@ide/protocol';
import { projectPrefix } from '../gate/worktrees';
import type { GitRun } from '../git/git-run';
import { diffOf } from '../git/git-service';
import { parseStatus } from '../git/status-parse';
import type { ShadowRepo } from '../history/shadow';
import { EMPTY_DIFF } from '../history/unified-diff';
import type { SpanBase } from './card-control-store';
import { toRootRelative, type Workdir } from './workdir';

/** One file changed in a span, root-relative, with the line counts git gives. */
export interface SpanFile { path: string; added: number; removed: number; binary: boolean; tooLarge: boolean; op: '+' | '~' | '-' }

/** A file as one span counted it: its diff is read from the span of this workdir. */
export interface SpanEntry extends SpanFile { workdir: string }

type Counts = Pick<SpanFile, 'added' | 'removed' | 'binary'>;

const READ = { readOnly: true };
const LANES = 8;
const FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv'];
const NO_INDEX = (path: string): string[] => ['--no-index', '--', '/dev/null', path];

const topPath = (workdir: Workdir, root: string, rel: string): string => `${workdir.relation === 'gitless' ? '' : projectPrefix(root)}${rel}`;

const tokens = (out: string): string[] => out.split('\0').filter((token) => token !== '');

const NONE: Counts = { added: 0, removed: 0, binary: false };

// An empty new file has no numstat line at all.
function counted(numstat: string): Counts {
  const [added, removed] = numstat.split('\t');
  if (added === undefined || removed === undefined) return NONE;
  return added === '-' || removed === '-' ? { added: 0, removed: 0, binary: true } : { added: Number(added), removed: Number(removed), binary: false };
}

// `--name-status -z --no-renames`: "<letter>\0<path>\0" per file.
function parseNames(out: string): Map<string, string> {
  const all = out.split('\0');
  const names = new Map<string, string>();
  for (let i = 0; i + 1 < all.length; i += 2) names.set(all[i + 1]!, all[i]!);
  return names;
}

// `--numstat -z --no-renames`: "<added>\t<removed>\t<path>\0" per file.
function parseNumstat(out: string): Map<string, Counts> {
  const counts = new Map<string, Counts>();
  for (const record of tokens(out)) {
    const second = record.indexOf('\t', record.indexOf('\t') + 1);
    if (second > 0) counts.set(record.slice(second + 1), counted(record.slice(0, second)));
  }
  return counts;
}

async function inLanes<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(LANES, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]!);
    }
  }));
  return out;
}

async function copyIndex(index: string, copy: string): Promise<void> {
  let written;
  try {
    written = await stat(index);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  await copyFile(index, copy, constants.COPYFILE_FICLONE);
  // git trusts an entry's stat only for a file older than the index: a copy dated now would hide a same-size edit made in the
  // second the owner's index was written. Floored to the second, the copy is never newer than the index it was copied from.
  await utimes(copy, written.atime, Math.floor(written.mtimeMs / 1000));
}

// `git diff <commit>` writes the stat cache back into the index it reads, whatever GIT_OPTIONAL_LOCKS says: it reads a copy.
async function withOwnIndex<T>(run: GitRun, use: (own: GitRun) => Promise<T>): Promise<T> {
  const index = (await run(['rev-parse', '--path-format=absolute', '--git-path', 'index'], READ)).trim();
  const dir = await mkdtemp(join(tmpdir(), 'coderay-span-'));
  try {
    const copy = join(dir, 'index');
    await copyIndex(index, copy);
    // A split index would write its shared part into the repository.
    return await use((args, options) => run(['-c', 'core.splitIndex=false', ...args], { ...options, env: { ...options?.env, GIT_INDEX_FILE: copy } }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// What the span is compared with: its head, or the empty tree in a repository that had no commit.
async function baseTree(run: GitRun, base: SpanBase): Promise<string> {
  return base.head ?? (await run(['hash-object', '-t', 'tree', '--stdin'], { ...READ, input: '' })).trim();
}

async function untrackedNow(run: GitRun, pathspec: string[] = []): Promise<string[]> {
  // A nested repository is listed as its folder, which has no lines of its own.
  return tokens(await run(['ls-files', '-o', '--exclude-standard', '-z', ...pathspec], READ)).filter((path) => !path.endsWith('/'));
}

// A folder replaced by a link since the span began would have a file outside the workdir read as if it were in it.
async function inWorkdir(top: string, abs: string): Promise<boolean> {
  const parent = await realpath(dirname(abs)).catch(() => null);
  if (parent === null) return true;
  const rel = relative(await realpath(top), parent);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function dirtyFile(shadow: ShadowRepo, top: string, abs: string, path: string, recorded: string | null, workdir: string): Promise<SpanEntry | null> {
  if (!(await inWorkdir(top, abs)) || ((await shadow.hash(abs))?.hash ?? null) === recorded) return null;
  const now = (await shadow.put(abs))?.hash ?? null;
  const diff = await shadow.diff(recorded, now);
  return {
    path, op: recorded === null ? '+' : now === null ? '-' : '~', added: diff.added, removed: diff.removed, binary: diff.binary, tooLarge: diff.missing, workdir,
  };
}

/** The base of a span starting now in `workdir`: its head and the content of every file dirty then, kept in the shadow repository. */
export async function recordSpan(run: GitRun, shadow: ShadowRepo, workdir: Workdir, root: string, now: number): Promise<SpanBase> {
  // One status gives the head and the dirty files of the same moment.
  const status = parseStatus(await run(['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind', '--no-renames', '--untracked-files=all'], READ));
  const dirty = new Map<string, string>();
  for (const file of status.files) {
    const rel = toRootRelative(workdir, root, file.path);
    if (rel !== null) dirty.set(rel, join(workdir.top, file.path));
  }
  const stored = await shadow.putMany([...new Set(dirty.values())]);
  return { workdir: workdir.top, head: status.sha, dirty: Object.fromEntries([...dirty].map(([rel, abs]) => [rel, stored.get(abs)?.hash ?? null])), at: now };
}

/** Every file that changed in `workdir` since the span began: commits made in it count, files dirty at its start only by what changed since. */
export async function spanFiles(run: GitRun, shadow: ShadowRepo, base: SpanBase, workdir: Workdir, root: string): Promise<SpanEntry[]> {
  const tree = await baseTree(run, base);
  const [[names, counts], untracked] = await Promise.all([
    withOwnIndex(run, (own) => Promise.all([
      own(['diff', '--name-status', '-z', '--no-renames', tree], READ).then(parseNames),
      own(['diff', ...FLAGS, '--numstat', '-z', '--no-renames', tree], READ).then(parseNumstat),
    ])),
    untrackedNow(run),
  ]);
  // Files outside the project, and those dirty at the start, are not git's to count.
  const byGit = (path: string): string | null => {
    const rel = toRootRelative(workdir, root, path);
    return rel === null || Object.hasOwn(base.dirty, rel) ? null : rel;
  };
  const files: SpanEntry[] = [];
  for (const [path, letter] of names) {
    const rel = byGit(path);
    if (rel !== null) files.push({ path: rel, op: letter === 'A' ? '+' : letter === 'D' ? '-' : '~', ...(counts.get(path) ?? NONE), tooLarge: false, workdir: base.workdir });
  }
  const fresh = untracked.flatMap((path) => {
    const rel = byGit(path);
    return rel === null || names.has(path) ? [] : [{ path, rel }];
  });
  const added = await inLanes(fresh, async ({ path, rel }): Promise<SpanEntry> =>
    ({ path: rel, op: '+', ...counted(await run(['diff', ...FLAGS, '--numstat', ...NO_INDEX(path)], { ...READ, okCodes: [1] })), tooLarge: false, workdir: base.workdir }));
  const changed = await inLanes(Object.entries(base.dirty), ([rel, recorded]) =>
    dirtyFile(shadow, workdir.top, join(workdir.top, topPath(workdir, root, rel)), rel, recorded, base.workdir));
  return [...files, ...added, ...changed.filter((file): file is SpanEntry => file !== null)];
}

/** The diff of one root-relative file over the span, against what it was at the span's start. */
export async function spanDiff(run: GitRun, shadow: ShadowRepo, base: SpanBase, workdir: Workdir, root: string, path: string): Promise<FileDiff> {
  const at = topPath(workdir, root, path);
  if (Object.hasOwn(base.dirty, path)) {
    const abs = join(workdir.top, at);
    return (await inWorkdir(workdir.top, abs)) ? shadow.diff(base.dirty[path] ?? null, (await shadow.put(abs))?.hash ?? null) : { ...EMPTY_DIFF };
  }
  const tree = await baseTree(run, base);
  const tracked = await withOwnIndex(run, async (own) =>
    ((await own(['diff', '--name-only', '-z', '--no-renames', tree, '--', at], READ)) === '' ? null : diffOf(own, [tree, '--', at])));
  if (tracked !== null) return tracked;
  return (await untrackedNow(run, ['--', at])).length > 0 ? diffOf(run, NO_INDEX(at)) : { ...EMPTY_DIFF };
}

/** The spans of several workdirs as one list: a path two of them changed keeps the entry with more changed lines. */
export function mergeSpans<T extends SpanFile>(perWorkdir: T[][]): T[] {
  const merged = new Map<string, T>();
  for (const file of perWorkdir.flat()) {
    const kept = merged.get(file.path);
    if (kept === undefined || file.added + file.removed > kept.added + kept.removed) merged.set(file.path, file);
  }
  return [...merged.values()];
}
