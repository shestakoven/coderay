import { MAX_NOTE, MAX_NOTES, MAX_TYPED, type CardPlanView, type PlanAnswerInput, type PlanNote, type PlanPartView } from '@ide/protocol';

/** The counter of the typed length shows from this length on. */
export const COUNT_FROM = 6000;

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

const withRole = (word: string, role: string): string => (role.trim() === '' ? word : `${word} · ${role}`);

export function statusLine(part: PlanPartView): string {
  switch (part.kind) {
    case 'read':
      return 'read only';
    case 'change':
      return part.alreadyExists ? 'change · Already exists' : withRole('change', part.role);
    case 'new':
      return withRole('new', part.role);
    case 'missing':
      return part.closest === null ? 'not in code' : `not in code → ${part.closest}`;
  }
}

export function countLine(plan: CardPlanView): string {
  const files = plural(plan.parts.length, 'file', 'files');
  if (plan.worktreeOutside) return `${files} · Worktree outside the project: links not checked`;
  if (!plan.indexReady) return `${files} · Code index not ready: links not checked yet`;
  const missing = plan.parts.filter((part) => part.kind === 'missing').length;
  return missing > 0 ? `${files} · ${missing} not in the code · drawn from the code index` : `${files} · drawn from the code index`;
}

export function splitPath(path: string): { dir: string; file: string } {
  const slash = path.lastIndexOf('/');
  return { dir: path.slice(0, slash + 1), file: path.slice(slash + 1) };
}

/** The closest real path as a missing part shows it: from where it parts from the part's own path, which its directory line already shows. */
export function closestTail(path: string, closest: string): string {
  const own = path.split('/');
  const other = closest.split('/');
  let shared = 0;
  while (shared < own.length - 1 && shared < other.length - 1 && own[shared] === other[shared]) shared += 1;
  return other.slice(shared).join('/');
}

export interface ListedNote {
  /** 0 on a note on the whole plan. */
  pin: number;
  path: string | null;
  text: string;
  /** Where the note is in the drafts. */
  index: number;
}

/** Notes on parts first, in the plan's order and numbered as their pins, then the notes on the whole plan; this is the order they are typed in. */
export function noteList(notes: PlanNote[], parts: PlanPartView[]): ListedNote[] {
  const order = new Map(parts.map((part, index) => [part.path, index]));
  const pinned = notes
    .map((note, index) => ({ note, index }))
    .filter(({ note }) => note.path !== null)
    .sort((a, b) => (order.get(a.note.path!) ?? parts.length) - (order.get(b.note.path!) ?? parts.length) || a.index - b.index);
  return [
    ...pinned.map(({ note, index }, at) => ({ pin: at + 1, path: note.path, text: note.text, index })),
    ...notes.flatMap((note, index) => (note.path === null ? [{ pin: 0, path: null, text: note.text, index }] : [])),
  ];
}

// What the core types for an answer, without the controls it strips (C0 but tab and newline, DEL, C1).
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

function noteLines(notes: PlanNote[]): string[] {
  let pinned = 0;
  return notes.map((note) => {
    if (note.path === null) return `- ${note.text}`;
    pinned += 1;
    return `${pinned}. ${note.path}: ${note.text}`;
  });
}

function answerText(answer: PlanAnswerInput): string {
  if (answer.kind === 'notes') return ['Not approved yet. Notes on the plan:', ...noteLines(answer.notes), 'Revise the plan and propose it again.'].join('\n');
  if (answer.notes.length === 0) return 'Plan approved. Go ahead.';
  return ['Plan approved, with notes:', ...noteLines(answer.notes)].join('\n');
}

export const typedLength = (answer: PlanAnswerInput): number => answerText(answer).replace(CONTROLS, '').length;

export const notesLength = (notes: PlanNote[]): number => typedLength({ kind: 'approve', notes });

/** Why an answer with these notes cannot be sent, as the core would refuse it; null when it can. */
export function answerLimit(answer: PlanAnswerInput): string | null {
  const { notes } = answer;
  if (notes.length > MAX_NOTES) return `At most ${MAX_NOTES} notes go with one answer. Remove ${plural(notes.length - MAX_NOTES, 'note', 'notes')}.`;
  if (notes.some((note) => note.text.length > MAX_NOTE)) return `A note is longer than ${MAX_NOTE} characters. Shorten it to send.`;
  const length = typedLength(answer);
  if (length > MAX_TYPED) return `Too long to type into the terminal: ${length} of ${MAX_TYPED} characters. Shorten the notes.`;
  return null;
}
