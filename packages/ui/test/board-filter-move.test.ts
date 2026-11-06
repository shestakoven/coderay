import { describe, expect, it } from 'vitest';
import { filteredMove, insertionIndex, keyboardMove, moveCardIn } from '../src/board/board-model';
import { board } from './board-fixtures';

describe('moves under a filter', () => {
  it('places a slot among the shown cards at its index on the whole column', () => {
    expect([
      insertionIndex(['a', 'h', 'b'], ['a', 'b'], 1), insertionIndex(['a', 'h', 'b'], ['a', 'b'], 2), insertionIndex(['h', 'a'], ['a'], 0), insertionIndex(['h'], [], 0),
    ]).toEqual([2, 3, 1, 0]);
  });

  it('steps over hidden cards and maps the arrow back to the board', () => {
    // Working shows p1 and d2; Done also holds the stopped d1 above d2.
    const inReview = moveCardIn(board(), 'p1', { columnId: 'col-review', toIndex: 0 });
    expect([
      filteredMove(inReview, 'working', 'p1', 'ArrowRight'), filteredMove(board(), 'working', 'd2', 'ArrowUp'), filteredMove(board(), 'all', 't2', 'ArrowRight'),
    ]).toEqual([{ columnId: 'col-done', toIndex: 1 }, null, keyboardMove(board(), 't2', 'ArrowRight')]);
  });
});
