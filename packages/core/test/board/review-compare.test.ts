import { describe, expect, it } from 'vitest';
import type { CardPlanView, PlanPartKind, PlanPartView, ReviewFileView } from '@ide/protocol';
import { compareReview, type OtherReport } from '../../src/board/review-compare';
import type { SpanFile } from '../../src/board/review-span';

const file = (path: string, over: Partial<SpanFile> = {}): SpanFile =>
  ({ path, op: '~', added: 1, removed: 0, binary: false, tooLarge: false, ...over }) as SpanFile;

const part = (path: string, kind: PlanPartKind): PlanPartView => ({ path, role: 'does a thing', kind, closest: null, alreadyExists: kind !== 'new', why: null });

const plan = (...parts: PlanPartView[]): CardPlanView => ({
  id: 'p1', revision: 1, title: 'Fix policy', summary: 'Move the check', parts, links: [], status: 'approved',
  editedBeforeAnswer: [], worktreeOutside: false, indexReady: true, gitless: false, proposedAt: 1, decidedAt: 2,
});

const other = (cardId: string, title: string, paths: string[], from: number, to: number | null): OtherReport =>
  ({ cardId, title, paths: new Set(paths), from, to });

const view = (path: string, kind: ReviewFileView['kind'], over: Partial<ReviewFileView> = {}): ReviewFileView =>
  ({ path, op: '~', added: 1, removed: 0, binary: false, tooLarge: false, kind, alsoChangedBy: null, ...over });

function review(over: Partial<Parameters<typeof compareReview>[0]>): ReviewFileView[] {
  return compareReview({ files: [], reported: new Set(), plan: null, source: 'agent', others: [], span: { from: 5, to: null }, ...over });
}

describe('compareReview', () => {
  it('classifies against the plan', () => {
    const result = review({
      plan: plan(
        part('src/beta.ts', 'change'), part('src/alpha.ts', 'change'), part('src/fresh.ts', 'new'),
        part('src/skipped.ts', 'change'), part('src/readme-only.ts', 'read'),
      ),
      files: [
        file('src/quiet.ts', { added: 2 }),
        file('src/fresh.ts', { op: '+', added: 10 }),
        file('src/off.ts', { added: 3, removed: 3 }),
        file('src/beta.ts', { added: 0, tooLarge: true }),
        file('assets/logo.png', { op: '+', added: 0, binary: true }),
        file('src/alpha.ts', { added: 5, removed: 2 }),
      ],
      reported: new Set(['src/alpha.ts', 'src/beta.ts', 'src/fresh.ts', 'src/off.ts', 'assets/logo.png', 'src/ghost.ts']),
    });

    expect(result).toEqual([
      view('assets/logo.png', 'off-plan', { op: '+', added: 0, binary: true }),
      view('src/off.ts', 'off-plan', { added: 3, removed: 3 }),
      view('src/quiet.ts', 'unreported', { added: 2 }),
      view('src/alpha.ts', 'as-planned', { added: 5, removed: 2 }),
      view('src/beta.ts', 'as-planned', { added: 0, tooLarge: true }),
      view('src/fresh.ts', 'as-planned', { op: '+', added: 10 }),
      expect.objectContaining({ path: 'src/ghost.ts', kind: 'reported-unchanged', added: 0, removed: 0, binary: false, tooLarge: false, alsoChangedBy: null }),
      view('src/skipped.ts', 'not-changed', { added: 0, removed: 0 }),
    ]);
  });

  it('an agent review without a plan keeps unreported files', () => {
    const result = review({
      files: [file('src/mine.ts', { added: 4, removed: 1 }), file('src/stray.ts', { op: '+', added: 2 })],
      reported: new Set(['src/mine.ts', 'src/ghost.ts']),
    });

    expect(result).toEqual([
      view('src/stray.ts', 'unreported', { op: '+', added: 2 }),
      view('src/mine.ts', 'no-plan', { added: 4, removed: 1 }),
      expect.objectContaining({ path: 'src/ghost.ts', kind: 'reported-unchanged', added: 0, removed: 0 }),
    ]);
  });

  it('an owner review is all no-plan', () => {
    const result = review({
      source: 'owner',
      plan: plan(part('src/a.ts', 'change'), part('src/skipped.ts', 'change')),
      files: [file('src/b.ts', { added: 2 }), file('src/a.ts', { added: 7, removed: 1 })],
    });

    expect(result).toEqual([view('src/a.ts', 'no-plan', { added: 7, removed: 1 }), view('src/b.ts', 'no-plan', { added: 2 })]);
  });

  it('marks a file two cards reported', () => {
    const result = review({
      span: { from: 5, to: 20 },
      files: ['a', 'b', 'c', 'd', 'e'].map((name) => file(`src/${name}.ts`)),
      reported: new Set(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts']),
      others: [
        other('c3', 'Ended before', ['src/a.ts'], 1, 4),
        other('c2', 'Fix login', ['src/a.ts'], 10, null),
        other('c4', 'Third card', ['src/a.ts'], 12, null),
        other('c5', 'Starts as it ends', ['src/b.ts'], 20, null),
        other('c6', 'Ends as it starts', ['src/c.ts'], 1, 5),
        other('c7', 'Starts later', ['src/d.ts'], 21, null),
      ],
    });

    expect(result.map((entry) => [entry.path, entry.kind, entry.alsoChangedBy])).toEqual([
      ['src/a.ts', 'no-plan', 'Fix login'],
      ['src/b.ts', 'no-plan', 'Starts as it ends'],
      ['src/c.ts', 'no-plan', 'Ends as it starts'],
      ['src/d.ts', 'no-plan', null],
      ['src/e.ts', 'no-plan', null],
    ]);
  });

  it('drops a file another card reported and this one did not', () => {
    const result = review({
      files: [file('src/mine.ts'), file('src/theirs.ts', { added: 9 }), file('src/late.ts', { added: 3 })],
      reported: new Set(['src/mine.ts']),
      others: [
        other('c2', 'Fix login', ['src/theirs.ts'], 10, null),
        other('c3', 'Ended before', ['src/late.ts'], 1, 4),
      ],
    });

    expect(result).toEqual([view('src/late.ts', 'unreported', { added: 3 }), view('src/mine.ts', 'no-plan')]);
  });

  it('keeps an unreported file nobody reported', () => {
    const result = review({
      plan: plan(part('src/planned.ts', 'change')),
      files: [file('src/planned.ts'), file('src/stray.ts', { added: 6, removed: 2 })],
      reported: new Set(['src/planned.ts']),
      others: [other('c2', 'Fix login', ['src/elsewhere.ts'], 10, null)],
    });

    expect(result).toEqual([view('src/stray.ts', 'unreported', { added: 6, removed: 2 }), view('src/planned.ts', 'as-planned')]);
  });
});
