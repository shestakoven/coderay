import { describe, expect, it } from 'vitest';
import { EMPTY_CONTROL, ENGINE_NAMES as PROTOCOL_ENGINE_NAMES, type BoardView, type CardControl, type CardPlanStatus, type CardPlanView, type CardReviewView, type CardStatus } from '@ide/protocol';
import { ENGINE_NAMES, filterCards, filterCounts, keyboardMove, metaItems, metaParts, statusChip, withoutColumn, type BoardFilter } from '../src/board/board-model';
import { board, card } from './board-fixtures';
import { THREE_ENGINES } from './model-fixtures';

type Key = Parameters<typeof keyboardMove>[2];

const shape = (view: BoardView): string[][] => view.columns.map((column) => column.cardIds);
const move = (cardId: string, key: Key) => keyboardMove(board(), cardId, key);

describe('board filters', () => {
  it('counts the cards each filter would show', () => {
    expect(filterCounts(board())).toEqual({ all: 6, 'needs-you': 1, working: 2, unread: 1 });
  });

  it('filterCards keeps empty columns', () => {
    const rows: Record<BoardFilter, string[][]> = {
      all: [['t1', 't2', 't3'], ['p1'], [], ['d1', 'd2']],
      'needs-you': [['t2'], [], [], []],
      working: [[], ['p1'], [], ['d2']],
      unread: [['t3'], [], [], []],
    };
    const input = board();
    for (const filter of Object.keys(rows) as BoardFilter[]) expect([filter, shape(filterCards(input, filter))]).toEqual([filter, rows[filter]]);
    const working = filterCards(input, 'working');
    expect([working.columns.map(({ id, name }) => [id, name]), working.cards.p1]).toEqual([input.columns.map(({ id, name }) => [id, name]), input.cards.p1]);
    expect(input).toEqual(board());
  });
});

describe('keyboardMove', () => {
  it('stops at the edges of the board and ignores a card it does not know', () => {
    expect([
      move('t1', 'ArrowUp'), move('t3', 'ArrowDown'), move('p1', 'ArrowUp'), move('p1', 'ArrowDown'), move('t1', 'ArrowLeft'), move('d1', 'ArrowRight'), move('d2', 'ArrowRight'), move('nope', 'ArrowDown'),
    ]).toEqual([null, null, null, null, null, null, null, null]);
  });

  it('reorders inside a column one place at a time', () => {
    expect([move('t1', 'ArrowDown'), move('t2', 'ArrowDown'), move('t3', 'ArrowUp'), move('d2', 'ArrowUp')]).toEqual([
      { columnId: 'col-todo', toIndex: 1 }, { columnId: 'col-todo', toIndex: 2 }, { columnId: 'col-todo', toIndex: 1 }, { columnId: 'col-done', toIndex: 0 },
    ]);
  });

  it('crosses to the next column at the same index, clamped to the end of it', () => {
    expect([move('t1', 'ArrowRight'), move('t2', 'ArrowRight'), move('t3', 'ArrowRight'), move('p1', 'ArrowRight'), move('p1', 'ArrowLeft'), move('d1', 'ArrowLeft'), move('d2', 'ArrowLeft')]).toEqual([
      { columnId: 'col-progress', toIndex: 0 }, { columnId: 'col-progress', toIndex: 1 }, { columnId: 'col-progress', toIndex: 1 },
      { columnId: 'col-review', toIndex: 0 }, { columnId: 'col-todo', toIndex: 0 }, { columnId: 'col-review', toIndex: 0 }, { columnId: 'col-review', toIndex: 0 },
    ]);
  });
});

describe('statusChip', () => {
  it('says each status in a word and gives it its own tone', () => {
    const chips = (['needs-you', 'working', 'unread', 'idle', 'stopped'] satisfies CardStatus[]).map((status) => statusChip(card('x', status)));
    expect(chips).toEqual([
      { text: 'Needs you', tone: 'needs-you' }, { text: 'Working', tone: 'working' }, { text: 'Unread', tone: 'unread' }, { text: 'Idle', tone: 'idle' }, { text: 'Stopped', tone: 'stopped' },
    ]);
  });
});

const planView = (status: CardPlanStatus, editedBeforeAnswer: string[] = [], proposedAt = 1): CardPlanView => ({
  id: 'plan-1', revision: 1, title: 'Plan', summary: '', parts: [], links: [], status, editedBeforeAnswer, worktreeOutside: false, indexReady: true, gitless: false, proposedAt,
  decidedAt: status === 'pending' ? null : 2,
});

const reviewView = (status: CardReviewView['status']): CardReviewView => ({
  id: 'review-1', source: 'agent', summary: null, files: [], links: [], planId: null, status, spanFrom: 1, computedAt: 2, decidedAt: status === 'pending' ? null : 3, worktreeOutside: false, gitless: false,
});

const cardWith = (status: CardStatus, control: Partial<CardControl>) => card('c', status, { control: { ...EMPTY_CONTROL, ...control } });

describe('statusChip', () => {
  it('precedence: failed, stopped, plan ready, review ready, the status, then a plan approved', () => {
    const rows: [string, ReturnType<typeof cardWith>, { text: string; tone: string }][] = [
      ['failed beats a pending plan', cardWith('failed', { plan: planView('pending') }), { text: 'Failed', tone: 'failed' }],
      ['stopped beats a pending review', cardWith('stopped', { review: reviewView('pending') }), { text: 'Stopped', tone: 'stopped' }],
      ['a pending plan with edits', cardWith('needs-you', { plan: planView('pending', ['src/a.ts']) }), { text: 'Edited before your answer', tone: 'warn' }],
      ['a pending plan names its guard', cardWith('needs-you', { plan: planView('pending') }), { text: 'Plan ready · stops by instruction', tone: 'needs-you' }],
      ['a pending review', cardWith('needs-you', { review: reviewView('pending') }), { text: 'Review ready', tone: 'needs-you' }],
      ['needs you otherwise, even after an approval', cardWith('needs-you', { plan: planView('approved') }), { text: 'Needs you', tone: 'needs-you' }],
      ['working, even after an approval', cardWith('working', { plan: planView('approved') }), { text: 'Working', tone: 'working' }],
      ['an approved plan, idle', cardWith('idle', { plan: planView('approved') }), { text: 'Plan approved', tone: 'plan' }],
      ['an answered plan, unread', cardWith('unread', { plan: planView('answered') }), { text: 'Plan approved', tone: 'plan' }],
      ['an approved plan with a review already', cardWith('idle', { plan: planView('approved'), review: reviewView('accepted') }), { text: 'Idle', tone: 'idle' }],
      ['an approved plan after the review it replaced', cardWith('idle', { plan: planView('approved', [], 5), review: reviewView('accepted') }), { text: 'Plan approved', tone: 'plan' }],
      ['a superseded plan has no chip', cardWith('idle', { plan: planView('superseded') }), { text: 'Idle', tone: 'idle' }],
      ['a plan sent back with notes has no chip', cardWith('unread', { plan: planView('notes') }), { text: 'Unread', tone: 'unread' }],
    ];
    expect(rows.map(([rule, view]) => [rule, statusChip(view)])).toEqual(rows.map(([rule, , chip]) => [rule, chip]));
  });
});

describe('metaParts', () => {
  const haiku = (control: Partial<CardControl>, branch: string | null = null) =>
    card('m', 'idle', { model: 'haiku', workdir: branch === null ? null : { path: '/work/app', branch }, control: { ...EMPTY_CONTROL, ...control } });

  it('follows the design order and skips absent items', () => {
    const everything = haiku({ context: { used: 84_000, window: 200_000 }, filesChanged: 3, mcpConnected: false }, 'feat/x');
    expect(metaParts(everything, THREE_ENGINES, 'Work')).toEqual(['Claude · Haiku 4.5', '42% context', 'feat/x', 'Work', '3 files changed', 'CodeRay tools not connected']);
    expect(metaParts(haiku({}), THREE_ENGINES, null)).toEqual(['Claude · Haiku 4.5']);
    expect(metaParts(haiku({ mcpConnected: true }), THREE_ENGINES, null)).toEqual(['Claude · Haiku 4.5']);
    expect(metaParts(haiku({ context: { used: 84_000, window: 200_000 }, filesChanged: 3 }), THREE_ENGINES, null)).toEqual(['Claude · Haiku 4.5', '42% context', '3 files changed']);
    expect(metaParts(haiku({ filesChanged: 3 }, 'feat/x'), THREE_ENGINES, 'Work')).toEqual(['Claude · Haiku 4.5', 'feat/x', 'Work', '3 files changed']);
  });

  it('shows the raw tokens in the context slot when the window is not known, the model id and the missing window in its tooltip', () => {
    const context = (model?: string) => haiku({ context: { used: 114_600, window: null, ...(model === undefined ? {} : { model }) } });
    expect(metaParts(context('claude-opus-5-6'), THREE_ENGINES, null)).toEqual(['Claude · Haiku 4.5', '114.6k tokens']);
    expect(metaItems(context('claude-opus-5-6'), THREE_ENGINES, null)).toEqual([
      { kind: 'engine', text: 'Claude · Haiku 4.5' }, { kind: 'context', text: '114.6k tokens', title: 'claude-opus-5-6 · window unknown' },
    ]);
    expect(metaItems(context(), THREE_ENGINES, null)[1]).toEqual({ kind: 'context', text: '114.6k tokens', title: 'window unknown' });
  });

  it('says whole percents, 1 at least and 100 at most, and files changed in the singular and not at all for none', () => {
    const percent = (used: number) => metaParts(haiku({ context: { used, window: 200_000 } }), THREE_ENGINES, null)[1];
    expect([percent(123_456), percent(100), percent(250_000), percent(0)]).toEqual(['62% context', '1% context', '100% context', undefined]);
    expect([1, 0].map((filesChanged) => metaParts(haiku({ filesChanged }), THREE_ENGINES, null)[1])).toEqual(['1 file changed', undefined]);
  });
});

describe('ENGINE_NAMES', () => {
  it('is the protocol names plus the terminal', () => {
    expect(ENGINE_NAMES).toEqual({ ...PROTOCOL_ENGINE_NAMES, shell: 'Terminal' });
  });
});

describe('withoutColumn', () => {
  it("hands a deleted column's cards to the end of the column on its left, or the next one for the first", () => {
    expect(shape(withoutColumn(board(), 'col-done'))).toEqual([['t1', 't2', 't3'], ['p1'], ['d1', 'd2']]);
    expect(shape(withoutColumn(board(), 'col-progress'))).toEqual([['t1', 't2', 't3', 'p1'], [], ['d1', 'd2']]);
    expect(shape(withoutColumn(board(), 'col-todo'))).toEqual([['p1', 't1', 't2', 't3'], [], ['d1', 'd2']]);
    expect(withoutColumn(board(), 'col-done').columns.map((column) => column.id)).toEqual(['col-todo', 'col-progress', 'col-review']);
  });

  it('leaves the board alone for an unknown column or the only one', () => {
    const only: BoardView = { columns: [{ id: 'c', name: 'Only', cardIds: ['t1'] }], cards: board().cards };
    expect([withoutColumn(board(), 'nope') === board(), withoutColumn(only, 'c')]).toEqual([false, only]);
    const view = board();
    expect(withoutColumn(view, 'nope')).toBe(view);
  });
});

describe('statusChip with a plan and a review both pending', () => {
  it('M2 names the newer of the two, as the session header does', () => {
    const both = (proposedAt: number) => cardWith('needs-you', { plan: planView('pending', [], proposedAt), review: reviewView('pending') });
    expect([statusChip(both(1)).text, statusChip(both(2)).text, statusChip(both(3)).text]).toEqual(['Review ready', 'Plan ready · stops by instruction', 'Plan ready · stops by instruction']);
  });
});
