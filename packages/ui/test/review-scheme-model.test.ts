import { describe, expect, it } from 'vitest';
import { MAX_DRAWN_PARTS } from '@ide/protocol';
import type { CardReviewView, ReviewFileKind, ReviewFileView } from '@ide/protocol';
import { counts, drawn, reviewCountLine, reviewStatusLine, worthALook } from '../src/scheme/review-scheme-model';

const file = (path: string, kind: ReviewFileKind = 'as-planned', extra: Partial<ReviewFileView> = {}): ReviewFileView => ({
  path, op: '~', added: 1, removed: 0, binary: false, tooLarge: false, kind, alsoChangedBy: null, ...extra,
});

const reviewOf = (files: ReviewFileView[], extra: Partial<CardReviewView> = {}): CardReviewView => ({
  id: 'review-1', source: 'agent', summary: null, files, links: [], planId: 'plan-1', status: 'pending', spanFrom: 0, computedAt: 200, decidedAt: null,
  worktreeOutside: false, gitless: false, ...extra,
});

describe('review scheme model', () => {
  it('reviewStatusLine per kind and op', () => {
    const line = (kind: ReviewFileKind, extra: Partial<ReviewFileView>) => reviewStatusLine(file('a.ts', kind, extra));

    expect(line('as-planned', { op: '+', added: 48 })).toBe('new · +48 · as planned');
    expect(line('as-planned', { op: '-', added: 0, removed: 12 })).toBe('deleted · −12 · as planned');
    expect(line('as-planned', { added: 13, removed: 3 })).toBe('+13 −3 · as planned');
    expect(line('off-plan', { added: 1 })).toBe('+1 · not in the plan');
    expect(line('unreported', { added: 7 })).toBe('+7 · not in your review');
    expect(line('unreported', { op: '+', added: 5 })).toBe('new · +5 · not in your review');
    expect(line('not-changed', { added: 0 })).toBe('planned · not changed');
    expect(line('reported-unchanged', { added: 0 })).toBe('reported · not changed');
    // No plan to compare with: the counts alone.
    expect(line('no-plan', { added: 2, removed: 1 })).toBe('+2 −1');
    expect(line('no-plan', { added: 0, removed: 0 })).toBe('no line changes');
    expect(line('as-planned', { added: 4, removed: 2, alsoChangedBy: 'Fix sign-in' })).toBe('+4 −2 · as planned · also changed by Fix sign-in');
    expect(line('no-plan', { added: 4, removed: 2, alsoChangedBy: 'Fix sign-in' })).toBe('+4 −2 · also changed by Fix sign-in');

    // A file git cannot count is said so, whatever its counts are.
    expect(line('as-planned', { op: '+', added: 0, binary: true })).toBe('new · binary · as planned');
    expect(line('no-plan', { added: 0, tooLarge: true })).toBe('too large to count');

    expect(counts(file('a.ts', 'no-plan', { added: 13, removed: 3 }))).toBe('+13 −3');
    expect(counts(file('a.ts', 'no-plan', { added: 48, removed: 0 }))).toBe('+48');
    expect(counts(file('a.ts', 'no-plan', { added: 0, removed: 12 }))).toBe('−12');
    expect(counts(file('a.ts', 'no-plan', { added: 0, removed: 0 }))).toBe('no line changes');
    expect(counts(file('a.png', 'no-plan', { added: 0, removed: 0, binary: true }))).toBe('binary');
    expect(counts(file('a.sql', 'no-plan', { added: 0, removed: 0, tooLarge: true }))).toBe('too large to count');
  });

  it('reviewCountLine sums the counts', () => {
    const files = [
      file('a.ts', 'as-planned', { added: 13, removed: 3 }),
      file('b.ts', 'as-planned', { added: 4, removed: 2 }),
      file('c.ts', 'off-plan', { added: 1 }),
      file('d.ts', 'as-planned', { added: 3 }),
      file('e.ts', 'as-planned', { added: 48 }),
    ];

    expect(reviewCountLine(reviewOf(files), null)).toBe('5 files · +69 −5 · drawn from the real diff');
    // The total the core counted wins over the files listed.
    expect(reviewCountLine(reviewOf(files), 8)).toBe('8 files · +69 −5 · drawn from the real diff');
    expect(reviewCountLine(reviewOf(files, { worktreeOutside: true }), null)).toBe('5 files · +69 −5 · Worktree outside the project: links not checked');
    expect(reviewCountLine(reviewOf([], { gitless: true }), null)).toBe('No git here: CodeRay cannot count changes');
  });

  it('worthALook lists the four kinds in the core order', () => {
    // The core sends off-plan, unreported, as-planned, no-plan, reported-unchanged, not-changed; the list keeps that order.
    const offA = file('packages/protocol/src/settings.ts', 'off-plan');
    const offB = file('packages/core/src/b.ts', 'off-plan');
    const unreported = file('packages/core/src/new.ts', 'unreported', { op: '+' });
    const plain = file('packages/core/src/a.ts', 'as-planned');
    const free = file('packages/core/src/free.ts', 'no-plan');
    const idle = file('packages/core/src/idle.ts', 'reported-unchanged', { added: 0 });
    const skipped = file('packages/ui/src/onboarding/Onboarding.tsx', 'not-changed', { added: 0 });

    expect(worthALook(reviewOf([offA, offB, unreported, plain, free, idle, skipped]))).toEqual([
      { file: offA, text: ' changed, but the plan did not list it.' },
      { file: offB, text: ' changed, but the plan did not list it.' },
      { file: unreported, text: ' changed but was not in your review.' },
      { file: idle, text: ' was reported as changed and did not change.' },
      { file: skipped, text: ' was in the plan and did not change.' },
    ]);
    expect(worthALook(reviewOf([plain, free]))).toEqual([]);
  });

  it('drawn keeps the core order, groups plain tests and overflows into more', () => {
    const plain = file('packages/core/src/a.ts', 'as-planned');
    // A name or a folder that only contains "test" is no test file.
    const latest = file('packages/core/src/contest/latest.ts', 'no-plan');
    const inTestDir = file('packages/core/test/a.ts', 'as-planned');
    const inTestsDir = file('packages/ui/src/__tests__/b.ts', 'no-plan');
    const spec = file('packages/ui/src/c.spec.ts', 'as-planned');
    const off = file('packages/protocol/src/settings.ts', 'off-plan');
    const offTest = file('packages/ui/test/off.test.ts', 'off-plan');
    const skipped = file('packages/ui/src/Onboarding.tsx', 'not-changed', { added: 0 });
    const unreported = file('packages/core/src/new.ts', 'unreported', { op: '+' });
    const idle = file('packages/core/src/idle.ts', 'reported-unchanged', { added: 0 });

    // The files come as the core orders them and stay so: nothing is moved up for being flagged, the plain tests leave for their group, a test
    // file that is off the plan stays a part of its own.
    const all = [off, offTest, unreported, plain, inTestDir, latest, inTestsDir, spec, idle, skipped];
    expect(drawn(all)).toEqual({ parts: [off, offTest, unreported, plain, latest, idle, skipped], tests: [inTestDir, inTestsDir, spec], more: [] });

    // The other ways a file is a test file; two of them are not yet a group.
    const e2e = file('packages/ui/e2e/board.ts', 'as-planned');
    const testsDir = file('packages/x/tests/a.ts', 'no-plan');
    const named = file('packages/y/src/b.test.tsx', 'as-planned');
    expect(drawn([e2e, testsDir, named])).toEqual({ parts: [], tests: [e2e, testsDir, named], more: [] });
    expect(drawn([plain, e2e, testsDir])).toEqual({ parts: [plain, e2e, testsDir], tests: [], more: [] });
  });

  it('drawn keeps to 40 boxes in all, the tests group and the more part among them', () => {
    const plainFiles = (count: number) => Array.from({ length: count }, (_, index) => file(`packages/core/src/f${index}.ts`, 'as-planned'));
    const threeTests = ['a', 'b', 'c'].map((name) => file(`packages/core/test/${name}.ts`, 'as-planned'));

    // Forty fit; with one more the 40th box is the more part, holding that file and the one before it.
    expect(drawn(plainFiles(MAX_DRAWN_PARTS))).toEqual({ parts: plainFiles(MAX_DRAWN_PARTS), tests: [], more: [] });
    const forty1 = plainFiles(MAX_DRAWN_PARTS + 1);
    expect(drawn(forty1)).toEqual({ parts: forty1.slice(0, MAX_DRAWN_PARTS - 1), tests: [], more: forty1.slice(MAX_DRAWN_PARTS - 1) });

    // The tests group takes a box: 39 files and the group fit, 40 files and the group do not.
    expect(drawn([...plainFiles(MAX_DRAWN_PARTS - 1), ...threeTests])).toEqual({ parts: plainFiles(MAX_DRAWN_PARTS - 1), tests: threeTests, more: [] });
    const over = plainFiles(MAX_DRAWN_PARTS);
    expect(drawn([...over, ...threeTests])).toEqual({ parts: over.slice(0, MAX_DRAWN_PARTS - 2), tests: threeTests, more: over.slice(MAX_DRAWN_PARTS - 2) });

    // Six hundred files in the core's order: the flagged file that comes first is drawn, the overflow is cut from the end.
    const late = file('packages/core/src/late.ts', 'off-plan');
    const many = plainFiles(599);
    const overflow = drawn([late, ...many]);
    expect(overflow.parts).toEqual([late, ...many.slice(0, MAX_DRAWN_PARTS - 2)]);
    expect(overflow.more).toEqual(many.slice(MAX_DRAWN_PARTS - 2));
    expect(overflow.more).toHaveLength(561);
    expect(overflow.tests).toEqual([]);
  });
});
