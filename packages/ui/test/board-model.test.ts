import { describe, expect, it } from 'vitest';
import { ENGINE_NAMES as PROTOCOL_ENGINE_NAMES, type BoardView, type CardStatus } from '@ide/protocol';
import { ENGINE_NAMES, filterCards, filterCounts, keyboardMove, statusChip, type BoardFilter } from '../src/board/board-model';
import { board, card } from './board-fixtures';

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

describe('ENGINE_NAMES', () => {
  it('is the protocol names plus the terminal', () => {
    expect(ENGINE_NAMES).toEqual({ ...PROTOCOL_ENGINE_NAMES, shell: 'Terminal' });
  });
});
