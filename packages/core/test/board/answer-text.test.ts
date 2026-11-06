import { describe, expect, it } from 'vitest';
import type { ReviewFileKind, ReviewFileView } from '@ide/protocol';
import { planAnswerText, reviewAnswerText, typedLength } from '../../src/board/answer-text';

const file = (kind: ReviewFileKind, path: string): ReviewFileView => ({
  path, op: '~', added: 3, removed: 1, binary: false, tooLarge: false, kind, alsoChangedBy: null,
});

describe('answer text', () => {
  it('approve plain', () => {
    expect(planAnswerText({ kind: 'approve', notes: [] })).toBe('Plan approved. Go ahead.');
  });

  it('approve with notes', () => {
    const notes = [
      { path: 'src/a.ts', text: 'Keep it small' },
      { path: 'src/b.ts', text: 'Rename the helper' },
      { path: null, text: 'Add a test' },
    ];
    expect(planAnswerText({ kind: 'approve', notes })).toBe(
      'Plan approved, with notes:\n1. src/a.ts: Keep it small\n2. src/b.ts: Rename the helper\n- Add a test',
    );
  });

  it('notes only', () => {
    const notes = [
      { path: 'src/a.ts', text: 'Too wide' },
      { path: null, text: 'Start with the store' },
    ];
    expect(planAnswerText({ kind: 'notes', notes })).toBe(
      'Not approved yet. Notes on the plan:\n1. src/a.ts: Too wide\n- Start with the store\nRevise the plan and propose it again.',
    );
  });

  it('accept', () => {
    expect(reviewAnswerText({ kind: 'accept' }, null)).toBe('Changes accepted.');
  });

  it('send back', () => {
    expect(reviewAnswerText({ kind: 'send-back', notes: ['Undo the rename', 'Add a test'] }, null)).toBe(
      'Changes sent back. Notes:\n- Undo the rename\n- Add a test\nFix these and show the review again.',
    );
  });

  it('ask why off plan', () => {
    expect(reviewAnswerText({ kind: 'ask-why', path: 'src/x.ts' }, file('off-plan', 'src/x.ts'))).toBe(
      'Why did you change src/x.ts? It was not in the approved plan.',
    );
  });

  it('ask why not changed', () => {
    expect(reviewAnswerText({ kind: 'ask-why', path: 'src/x.ts' }, file('not-changed', 'src/x.ts'))).toBe(
      'The plan said you would change src/x.ts, but it did not change. Why?',
    );
  });

  it('ask why unreported', () => {
    expect(reviewAnswerText({ kind: 'ask-why', path: 'src/x.ts' }, file('unreported', 'src/x.ts'))).toBe(
      'src/x.ts changed but was not in your review. Did you change it?',
    );
  });

  it('ask why reported unchanged', () => {
    expect(reviewAnswerText({ kind: 'ask-why', path: 'src/x.ts' }, file('reported-unchanged', 'src/x.ts'))).toBe(
      'You reported src/x.ts as changed, but it did not change. Why?',
    );
  });

  it('typedLength is the length of the text typed to the agent', () => {
    const notes = [{ path: 'src/a.ts', text: 'Keep it small' }, { path: null, text: 'Add a test' }];
    const off = file('off-plan', 'src/x.ts');

    expect(typedLength({ kind: 'accept' }, null)).toBe('Changes accepted.'.length);
    expect(typedLength({ kind: 'approve', notes }, null)).toBe(planAnswerText({ kind: 'approve', notes }).length);
    expect(typedLength({ kind: 'ask-why', path: 'src/x.ts' }, off)).toBe(reviewAnswerText({ kind: 'ask-why', path: 'src/x.ts' }, off).length);
    expect(typedLength({ kind: 'approve', notes: [] }, null)).toBe(24);
  });
});
