import { isAbsolute, relative, sep } from 'node:path';
import type { FileEdge, PlanLinkView, PlanPartView } from '@ide/protocol';
import { realTarget } from '../gate/paths';
import { projectPath } from '../plans/plan-input';
import { toRootRelative, worktreeOutside, type Workdir } from './workdir';

export interface PlanPartInput {
  path: string;
  role: string;
  kind: 'read' | 'change' | 'new';
  why?: string;
}

/** Paths in `indexed`, `tracked`, `edges` and the ones `exists` is asked about are relative to the project root. */
export interface PlanCheckInput {
  parts: PlanPartInput[];
  links: { from: string; to: string; label?: string }[];
  root: string;
  workdir: Workdir;
  indexed: ReadonlySet<string>;
  tracked: ReadonlySet<string>;
  exists: (rel: string) => boolean;
  edges: readonly FileEdge[];
  indexReady: boolean;
}

export interface PlanCheck {
  parts: PlanPartView[];
  links: PlanLinkView[];
}

const SLASH = 47;
const MAX_DISTANCE = 8;

/** A plan path as a path relative to the project root, posix; null when it lies outside the project and the card's worktree. */
export function normalizePlanPath(path: string, root: string, workdir: Workdir): string | null {
  const inRoot = projectPath(path, root);
  if (inRoot !== null || !worktreeOutside(workdir, root)) return inRoot;
  const rel = relative(workdir.top, realTarget(path, workdir.top));
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return toRootRelative(workdir, root, rel.split(sep).join('/'));
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const textOf = (text: string | undefined): string | null => text?.trim() || null;

function* both(a: ReadonlySet<string>, b: Iterable<string>): Iterable<string> {
  yield* a;
  for (const path of b) if (!a.has(path)) yield path;
}

export function checkPlan(input: PlanCheckInput): PlanCheck {
  const { root, workdir, tracked, exists } = input;
  const useIndex = input.indexReady && !worktreeOutside(workdir, root);
  const indexed: ReadonlySet<string> = useIndex ? input.indexed : new Set();
  const normalized = new Map<string, string | null>();
  const keyOf = (path: string): string => {
    if (!normalized.has(path)) normalized.set(path, normalizePlanPath(path, root, workdir));
    return normalized.get(path) ?? path;
  };

  let known: PathIndex | null = null;
  const parts: PlanPartView[] = [];
  const existing = new Map<string, boolean>();
  for (const part of input.parts) {
    const key = keyOf(part.path);
    if (existing.has(key)) continue;
    const rel = normalized.get(part.path) ?? null;
    const found = rel !== null && (indexed.has(rel) || tracked.has(rel) || exists(rel));
    existing.set(key, found);
    const why = textOf(part.why);
    if (rel === null) parts.push({ path: part.path, role: part.role, kind: 'missing', closest: null, alreadyExists: false, why });
    else if (found) parts.push({ path: rel, role: part.role, kind: part.kind === 'new' ? 'change' : part.kind, closest: null, alreadyExists: part.kind === 'new', why });
    else if (part.kind === 'new') parts.push({ path: rel, role: part.role, kind: 'new', closest: null, alreadyExists: false, why });
    else parts.push({ path: rel, role: part.role, kind: 'missing', closest: closestIn(rel, (known ??= indexPaths(both(indexed, tracked)))), alreadyExists: false, why });
  }

  const code = new Map<string, PlanLinkView>();
  if (useIndex) {
    for (const { from, to } of input.edges) {
      const key = `${from}\n${to}`;
      if (from === to || existing.get(from) !== true || existing.get(to) !== true || code.has(key)) continue;
      code.set(key, { from, to, source: 'code', label: null });
    }
  }

  // A claim the code confirms is a code link that keeps the agent's label.
  const claims: PlanLinkView[] = [];
  const claimed = new Set<string>();
  for (const link of input.links) {
    const from = keyOf(link.from);
    const to = keyOf(link.to);
    const key = `${from}\n${to}`;
    if (from === to || !existing.has(from) || !existing.has(to) || claimed.has(key)) continue;
    claimed.add(key);
    const label = textOf(link.label);
    const confirmed = code.get(key);
    if (confirmed) confirmed.label = label;
    else claims.push({ from, to, source: 'agent', label });
  }
  const codeLinks = [...code.values()].sort((a, b) => (a.from === b.from ? compare(a.to, b.to) : compare(a.from, b.from)));
  return { parts, links: [...claims, ...codeLinks] };
}

/** How many trailing directory segments two paths share; `aDir`/`bDir` are the lengths of their directory parts. */
function sharedDirs(a: string, aDir: number, b: string, bDir: number): number {
  if (aDir === 0 || bDir === 0) return 0;
  let shared = 0;
  for (let i = aDir - 1, j = bDir - 1; ; i -= 1, j -= 1) {
    const ca = i < 0 ? SLASH : a.charCodeAt(i);
    if (ca !== (j < 0 ? SLASH : b.charCodeAt(j))) return shared;
    if (ca === SLASH) shared += 1;
    if (i < 0 || j < 0) return shared;
  }
}

/** The edit distance of `a` and `b` when it is at most `bound`, else `bound + 1`; `prev` and `cur` hold at least `b.length + 1` cells. */
function distance(a: string, b: string, bound: number, prev: Int32Array, cur: Int32Array): number {
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && start < endB && a.charCodeAt(start) === b.charCodeAt(start)) start += 1;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
    endA -= 1;
    endB -= 1;
  }
  const n = endA - start;
  const m = endB - start;
  const over = bound + 1;
  if (Math.abs(n - m) > bound) return over;
  if (n === 0 || m === 0) return n + m;
  let above = prev;
  let row = cur;
  for (let j = 0; j <= Math.min(m, bound); j += 1) above[j] = j;
  if (over <= m) above[over] = over;
  // Only cells within `bound` of the diagonal can stay within `bound`; the ones beside the band read as over it.
  for (let i = 1; i <= n; i += 1) {
    const ca = a.charCodeAt(start + i - 1);
    const lo = Math.max(1, i - bound);
    const hi = Math.min(m, i + bound);
    row[lo - 1] = lo === 1 ? i : over;
    let least = row[lo - 1]!;
    for (let j = lo; j <= hi; j += 1) {
      const swap = above[j - 1]! + (ca === b.charCodeAt(start + j - 1) ? 0 : 1);
      const value = Math.min(swap, above[j]! + 1, row[j - 1]! + 1);
      row[j] = value;
      if (value < least) least = value;
    }
    if (hi < m) row[hi + 1] = over;
    if (least > bound) return over;
    const done = above;
    above = row;
    row = done;
  }
  return Math.min(above[m]!, over);
}

interface PathIndex {
  byName: Map<string, string[]>;
  byLength: (string[] | undefined)[];
}

const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

function indexPaths(paths: Iterable<string>): PathIndex {
  const byName = new Map<string, string[]>();
  const byLength: (string[] | undefined)[] = [];
  for (const path of paths) {
    const name = nameOf(path);
    const named = byName.get(name);
    if (named) named.push(path);
    else byName.set(name, [path]);
    (byLength[path.length] ??= []).push(path);
  }
  return { byName, byLength };
}

/** Of the paths with the same file name: the most shared trailing directories, then the fewest edits, then the smaller path. */
function bestNamed(path: string, named: readonly string[]): string {
  const slash = path.lastIndexOf('/');
  const dir = Math.max(slash, 0);
  const nameLength = path.length - slash - 1;
  let most = -1;
  let tied: string[] = [];
  let longest = 0;
  for (const candidate of named) {
    const shared = sharedDirs(path, dir, candidate, Math.max(candidate.length - nameLength - 1, 0));
    if (shared > most) {
      most = shared;
      tied = [candidate];
    } else if (shared === most) tied.push(candidate);
    longest = Math.max(longest, candidate.length);
  }
  if (tied.length === 1) return tied[0]!;
  const prev = new Int32Array(longest + 1);
  const cur = new Int32Array(longest + 1);
  let best = tied[0]!;
  let fewest = Infinity;
  for (const candidate of tied) {
    const edits = distance(path, candidate, path.length + candidate.length, prev, cur);
    if (edits < fewest || (edits === fewest && candidate < best)) {
      best = candidate;
      fewest = edits;
    }
  }
  return best;
}

/** A lower bound of the edit distance to `b`: its characters left over once the path's (counted in `own`) are used up, stopping past `bound`. Non-ASCII characters share one count, which only lowers the bound. */
function charsApart(b: string, own: Int32Array, left: Int32Array, bound: number): number {
  left.set(own);
  let extra = 0;
  for (let i = 0; i < b.length && extra <= bound; i += 1) {
    const c = Math.min(b.charCodeAt(i), 127);
    if (left[c]! > 0) left[c]! -= 1;
    else extra += 1;
  }
  return extra;
}

/** The path the fewest edits away, at most a third of the path's length and at most 8; the smaller path on a tie. */
function nearest(path: string, byLength: readonly (string[] | undefined)[]): string | null {
  const limit = Math.min(MAX_DISTANCE, Math.floor(path.length / 3));
  const prev = new Int32Array(path.length + limit + 2);
  const cur = new Int32Array(path.length + limit + 2);
  const own = new Int32Array(128);
  for (let i = 0; i < path.length; i += 1) own[Math.min(path.charCodeAt(i), 127)]! += 1;
  const left = new Int32Array(128);
  let near: string | null = null;
  let nearDistance = limit + 1;
  for (let length = Math.max(0, path.length - limit); length <= path.length + limit; length += 1) {
    for (const candidate of byLength[length] ?? []) {
      const bound = near !== null && candidate < near ? nearDistance : nearDistance - 1;
      if (bound < 0 || Math.abs(candidate.length - path.length) > bound) continue;
      if (charsApart(candidate, own, left, bound) > bound) continue;
      const found = distance(path, candidate, bound, prev, cur);
      if (found <= bound) {
        near = candidate;
        nearDistance = found;
      }
    }
  }
  return near;
}

function closestIn(path: string, known: PathIndex): string | null {
  const named = known.byName.get(nameOf(path));
  return named ? bestNamed(path, named) : nearest(path, known.byLength);
}

/** The real path a missing plan path most likely means: one with the same file name, else one a few edits away; null when none is close. */
export function closestPath(path: string, candidates: Iterable<string>): string | null {
  return closestIn(path, indexPaths(candidates));
}
