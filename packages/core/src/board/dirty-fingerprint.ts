import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { GitError, type GitRun } from '../git/git-run';

/** The commit a repository is on and the content hash of every file `git status` lists, '' for a deleted one. */
export interface Fingerprint {
  head: string | null;
  files: Record<string, string>;
}

const READ = { readOnly: true };
const STATUS = ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=all'];
// --stdin-paths reads one path a line and unquotes a line that starts with a quote, as git quotes paths.
const NEEDS_QUOTES = /[\x00-\x1f"\\]/;

const octal = (char: string): string => `\\${char.charCodeAt(0).toString(8).padStart(3, '0')}`;
const pathLine = (path: string): string => (NEEDS_QUOTES.test(path) ? `"${path.replace(/["\\]/g, '\\$&').replace(/[\x00-\x1f]/g, octal)}"` : path);

const GONE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

// A path with no file content now (removed, replaced by a directory, a broken link) counts as deleted.
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (GONE.has((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

// Porcelain status and hash-object --stdin-paths both take paths from the repository top, wherever `run` runs.
async function look(run: GitRun): Promise<Fingerprint> {
  const [top = '', head = ''] = (await run(['rev-parse', '--show-toplevel', '--verify', '-q', 'HEAD'], { ...READ, okCodes: [1] })).split('\n');
  const paths = (await run(STATUS, READ)).split('\0').filter((entry) => entry.length > 3 && !entry.endsWith('/')).map((entry) => entry.slice(3));
  const present = await Promise.all(paths.map((path) => isFile(join(top, path))));
  const hashed = paths.filter((_, i) => present[i]);
  // Fingerprints are only compared with each other: the repository's clean filters (LFS, a required one that cannot run here) stay out.
  const hashes = hashed.length === 0 ? [] : (await run(['hash-object', '--no-filters', '--stdin-paths'], { ...READ, input: `${hashed.map(pathLine).join('\n')}\n` })).trim().split('\n');
  if (hashes.length !== hashed.length) throw new GitError('git hash-object did not give one hash per path');
  const hashOf = new Map(hashed.map((path, i) => [path, hashes[i]!]));
  return { head: head === '' ? null : head, files: Object.fromEntries(paths.map((path) => [path, hashOf.get(path) ?? ''])) };
}

export async function fingerprint(run: GitRun): Promise<Fingerprint> {
  try {
    return await look(run);
  } catch {
    // A file removed between the status and the hash fails the whole hash-object call; the next status no longer lists it.
    return look(run);
  }
}

const own = (files: Record<string, string>, path: string): string | undefined => (Object.hasOwn(files, path) ? files[path] : undefined);

/** The files edited between two fingerprints: changed, new or gone since `before`, and those committed in between, sorted. */
export function editedSince(before: Fingerprint, now: Fingerprint, committed: string[]): string[] {
  const edited = new Set(committed);
  for (const [path, hash] of Object.entries(now.files)) if (own(before.files, path) !== hash) edited.add(path);
  for (const path of Object.keys(before.files)) if (!Object.hasOwn(now.files, path)) edited.add(path);
  return [...edited].sort();
}
