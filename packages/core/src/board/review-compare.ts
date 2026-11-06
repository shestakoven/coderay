import type { CardPlanView, ReviewFileKind, ReviewFileView } from '@ide/protocol';
import type { SpanFile } from './review-span';

/** Another card's agent review of the same project: the files it reported over its span. */
export interface OtherReport { cardId: string; title: string; paths: ReadonlySet<string>; from: number; to: number | null }

interface ReviewInput {
  files: SpanFile[];
  reported: ReadonlySet<string>;
  plan: CardPlanView | null;
  source: 'agent' | 'owner';
  others: OtherReport[];
  span: { from: number; to: number | null };
}

// Real changes come before the paths that did not change, so a long list of those never pushes a change out of the capped review.
const ORDER: Record<ReviewFileKind, number> = { 'off-plan': 0, unreported: 1, 'as-planned': 2, 'no-plan': 3, 'reported-unchanged': 4, 'not-changed': 5 };

const unchanged = (path: string, kind: ReviewFileKind): ReviewFileView =>
  ({ path, op: '~', added: 0, removed: 0, binary: false, tooLarge: false, kind, alsoChangedBy: null });

/** The span's files as the review shows them: each against what the agent reported and, for an agent review, the approved plan. */
export function compareReview(input: ReviewInput): ReviewFileView[] {
  const { files, reported, plan, span } = input;
  const agent = input.source === 'agent';
  const overlapping = input.others.filter((other) => other.from <= (span.to ?? Infinity) && (other.to ?? Infinity) >= span.from);
  const reportedBy = (path: string): string | null => overlapping.find((other) => other.paths.has(path))?.title ?? null;
  // A part to read was never meant to change.
  const planned = new Set(agent ? (plan?.parts ?? []).filter((part) => part.kind === 'change' || part.kind === 'new').map((part) => part.path) : []);
  const kindOf = (mine: boolean, path: string): ReviewFileKind => {
    if (!agent) return 'no-plan';
    if (!mine) return 'unreported';
    if (plan === null) return 'no-plan';
    return planned.has(path) ? 'as-planned' : 'off-plan';
  };

  const views: ReviewFileView[] = [];
  const changed = new Set<string>();
  for (const { path, op, added, removed, binary, tooLarge } of files) {
    changed.add(path);
    const mine = reported.has(path);
    const other = reportedBy(path);
    // Another card's own change, shown on that card.
    if (!mine && other !== null) continue;
    views.push({ path, op, added, removed, binary, tooLarge, kind: kindOf(mine, path), alsoChangedBy: mine ? other : null });
  }
  if (agent) {
    for (const path of reported) if (!changed.has(path)) views.push(unchanged(path, 'reported-unchanged'));
    for (const path of planned) if (!changed.has(path) && !reported.has(path)) views.push(unchanged(path, 'not-changed'));
  }
  return views.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
