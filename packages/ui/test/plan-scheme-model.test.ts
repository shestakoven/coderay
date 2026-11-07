import { describe, expect, it } from 'vitest';
import type { CardPlanView, PlanNote, PlanPartView } from '@ide/protocol';
import { countLine, noteList, notesLength, splitPath, statusLine } from '../src/scheme/plan-scheme-model';

const part = (path: string, kind: PlanPartView['kind'], role = '', extra: Partial<PlanPartView> = {}): PlanPartView => ({
  path, role, kind, closest: null, alreadyExists: false, why: null, ...extra,
});

const plan = (parts: PlanPartView[], extra: Partial<CardPlanView> = {}): CardPlanView => ({
  id: 'plan-1', revision: 1, title: 'Gate small edits', summary: '', parts, links: [], status: 'pending', editedBeforeAnswer: [],
  worktreeOutside: false, indexReady: true, gitless: false, proposedAt: 100, decidedAt: null, ...extra,
});

const GATE = 'packages/core/src/gate';
const files = (count: number): PlanPartView[] => Array.from({ length: count }, (_, index) => part(`${GATE}/file-${index}.ts`, 'change', 'does a thing'));

describe('plan scheme model', () => {
  it('statusLine per kind', () => {
    const path = `${GATE}/hook-gate.ts`;
    expect(statusLine(part(path, 'read', 'hands the call on'))).toBe('read only');
    expect(statusLine(part(path, 'change', 'asks the budget first'))).toBe('change · asks the budget first');
    expect(statusLine(part(path, 'change', 'asks the budget first', { alreadyExists: true }))).toBe('change · Already exists');
    expect(statusLine(part(path, 'new', '3 files per task'))).toBe('new · 3 files per task');
    expect(statusLine(part(path, 'missing', 'reads the policy', { closest: 'packages/core/src/policy/policy.ts' }))).toBe('not in code → packages/core/src/policy/policy.ts');
    expect(statusLine(part(path, 'missing', 'reads the policy'))).toBe('not in code');
  });

  it('countLine with missing parts, outside a worktree and before the index', () => {
    const missing = part(`${GATE}/policy.ts`, 'missing', 'reads the policy');

    expect(countLine(plan(files(3)))).toBe('3 files · drawn from the code index');
    // Files in the code are counted apart from the ones that are not (A2: six parts, one missing, read `5 files · 1 not in the code`).
    expect(countLine(plan([...files(5), missing]))).toBe('5 files · 1 not in the code · drawn from the code index');
    expect(countLine(plan([...files(2), missing, { ...missing, path: `${GATE}/other.ts` }]))).toBe('2 files · 2 not in the code · drawn from the code index');
    expect(countLine(plan(files(3), { worktreeOutside: true }))).toBe('3 files · Worktree outside the project: links not checked');
    expect(countLine(plan(files(3), { indexReady: false }))).toBe('3 files · Code index not ready: links not checked yet');
    expect(countLine(plan(files(3), { worktreeOutside: true, indexReady: false }))).toBe('3 files · Worktree outside the project: links not checked');
  });

  it('splitPath keeps the directory with its trailing slash', () => {
    expect(splitPath('packages/core/src/gate/hook-gate.ts')).toEqual({ dir: 'packages/core/src/gate/', file: 'hook-gate.ts' });
    expect(splitPath('README.md')).toEqual({ dir: '', file: 'README.md' });
  });

  it('noteList numbers pins in part order', () => {
    const parts = [part(`${GATE}/a.ts`, 'read'), part(`${GATE}/b.ts`, 'change', 'x'), part(`${GATE}/c.ts`, 'new', 'y')];
    const notes: PlanNote[] = [
      { path: `${GATE}/c.ts`, text: 'third part, written first' },
      { path: null, text: 'about the whole plan' },
      { path: `${GATE}/a.ts`, text: 'first part, written last' },
    ];

    const listed = noteList(notes, parts);
    expect(listed.map((note) => [note.path, note.text])).toEqual([
      [`${GATE}/a.ts`, 'first part, written last'],
      [`${GATE}/c.ts`, 'third part, written first'],
      [null, 'about the whole plan'],
    ]);
    expect(listed.slice(0, 2).map((note) => note.pin)).toEqual([1, 2]);
    expect(noteList([], parts)).toEqual([]);
  });

  it('notesLength is the typed length of the approve-with-notes text', () => {
    const pinned: PlanNote = { path: `${GATE}/hook-gate.ts`, text: 'Ask first.' };
    const free: PlanNote = { path: null, text: 'Keep it small.' };
    const typed = 'Plan approved, with notes:\n1. packages/core/src/gate/hook-gate.ts: Ask first.\n- Keep it small.';
    expect(notesLength([pinned, free])).toBe(typed.length);

    // A newline inside a note is typed; an escape character never reaches the terminal.
    const twoLines: PlanNote = { path: null, text: 'one\ntwo' };
    const escape: PlanNote = { path: null, text: 'red\u001b[31m' };
    expect(notesLength([twoLines])).toBe('Plan approved, with notes:\n- one\ntwo'.length);
    expect(notesLength([escape])).toBe('Plan approved, with notes:\n- red[31m'.length);
  });
});
