import { MAX_DRAWN_PARTS, type CardReviewView, type ReviewFileKind, type ReviewFileView } from '@ide/protocol';

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** Files git found no change in: they have no diff to open. */
export const UNCHANGED: ReadonlySet<ReviewFileKind> = new Set(['not-changed', 'reported-unchanged']);

/** The kinds worth a look before accepting, in the order they are listed and drawn. */
const FLAGGED: ReviewFileKind[] = ['off-plan', 'not-changed', 'unreported', 'reported-unchanged'];

const KIND_WORD: Partial<Record<ReviewFileKind, string>> = { 'as-planned': 'as planned', 'off-plan': 'not in the plan', unreported: 'not in your review' };

const WORTH: Partial<Record<ReviewFileKind, string>> = {
  'off-plan': ' changed, but the plan did not list it.',
  'not-changed': ' was in the plan and did not change.',
  unreported: ' changed but was not in your review.',
  'reported-unchanged': ' was reported as changed and did not change.',
};

/** Added and removed lines, a zero side left out. */
export function sums(added: number, removed: number): string {
  if (added === 0 && removed === 0) return 'no line changes';
  return [added > 0 ? `+${added}` : '', removed > 0 ? `−${removed}` : ''].filter(Boolean).join(' ');
}

export function counts(file: ReviewFileView): string {
  if (file.binary) return 'binary';
  if (file.tooLarge) return 'too large to count';
  return sums(file.added, file.removed);
}

/** The line counts of several files together. */
export function groupCounts(files: ReviewFileView[]): string {
  const counted = files.filter((file) => !file.binary && !file.tooLarge);
  return sums(counted.reduce((total, file) => total + file.added, 0), counted.reduce((total, file) => total + file.removed, 0));
}

export function reviewStatusLine(file: ReviewFileView): string {
  const also = file.alsoChangedBy === null ? '' : ` · also changed by ${file.alsoChangedBy}`;
  if (file.kind === 'not-changed') return `planned · not changed${also}`;
  if (file.kind === 'reported-unchanged') return `reported · not changed${also}`;
  const op = file.op === '+' ? 'new · ' : file.op === '-' ? 'deleted · ' : '';
  const word = KIND_WORD[file.kind];
  return `${op}${counts(file)}${word === undefined ? '' : ` · ${word}`}${also}`;
}

/** The files the review counts as changed. */
export const changedFiles = (review: CardReviewView): ReviewFileView[] => review.files.filter((file) => !UNCHANGED.has(file.kind));

export function reviewCountLine(review: CardReviewView, total: number | null): string {
  if (review.gitless) return 'No git here: CodeRay cannot count changes';
  const changed = changedFiles(review);
  const counted = changed.filter((file) => !file.binary && !file.tooLarge);
  const added = counted.reduce((sum, file) => sum + file.added, 0);
  const removed = counted.reduce((sum, file) => sum + file.removed, 0);
  const lines = added === 0 && removed === 0 ? '' : ` · ${sums(added, removed)}`;
  const tail = review.worktreeOutside ? 'Worktree outside the project: links not checked' : 'drawn from the real diff';
  return `${plural(total ?? changed.length, 'file', 'files')}${lines} · ${tail}`;
}

const flagOrder = (file: ReviewFileView): number => FLAGGED.indexOf(file.kind);

const flaggedOf = (files: ReviewFileView[]): ReviewFileView[] =>
  files.filter((file) => flagOrder(file) !== -1).sort((a, b) => flagOrder(a) - flagOrder(b));

export function worthALook(review: CardReviewView): { file: ReviewFileView; text: string }[] {
  return flaggedOf(review.files).map((file) => ({ file, text: WORTH[file.kind]! }));
}

const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'e2e']);

export function isTestFile(path: string): boolean {
  const segments = path.split('/');
  const name = segments.pop() ?? '';
  return segments.some((segment) => TEST_DIRS.has(segment)) || /\.(test|spec)\.[^.]+$/.test(name);
}

const plain = (file: ReviewFileView): boolean => file.kind === 'as-planned' || file.kind === 'no-plan';

// Fewer plain test files than this stay parts of their own.
const TESTS_FROM = 3;

/** The parts of the scheme: flagged files first, then the rest in the review's order; plain test files as one group; past the limit, the overflow. */
export function drawn(files: ReviewFileView[]): { parts: ReviewFileView[]; tests: ReviewFileView[]; more: ReviewFileView[] } {
  const testFiles = files.filter((file) => plain(file) && isTestFile(file.path));
  const tests = testFiles.length >= TESTS_FROM ? testFiles : [];
  const grouped = new Set(tests);
  const ordered = [...flaggedOf(files), ...files.filter((file) => flagOrder(file) === -1 && !grouped.has(file))];
  return { parts: ordered.slice(0, MAX_DRAWN_PARTS), tests, more: ordered.slice(MAX_DRAWN_PARTS) };
}

/** The directories of a group of files, each once, in the order they come. */
export function directoriesOf(files: ReviewFileView[]): string {
  return [...new Set(files.map((file) => file.path.slice(0, Math.max(0, file.path.lastIndexOf('/')))))].filter(Boolean).join(', ');
}

/** The review's name: the first line of its summary, else what kind of review it is. */
export function reviewHeading(review: CardReviewView): string {
  const title = review.summary?.trim().split('\n')[0]?.trim();
  if (title) return title;
  return review.source === 'owner' ? 'Review · on demand' : 'Review';
}

/** The summary under the heading: what follows its first line. */
export function summaryBody(review: CardReviewView): string {
  const lines = review.summary?.trim().split('\n') ?? [];
  return lines.slice(1).join('\n').trim();
}
