import type { BoardView, CardView } from '@ide/protocol';

export type BoardFilter = 'all' | 'needs-you' | 'working' | 'unread';

export type ArrowKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';

export type ChipTone = 'needs-you' | 'working' | 'unread' | 'idle' | 'stopped';

export interface CardPlace {
  columnId: string;
  toIndex: number;
}

export const FILTERS: readonly { id: BoardFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'needs-you', label: 'Needs you' },
  { id: 'working', label: 'Working' },
  { id: 'unread', label: 'Unread' },
];

const shows = (filter: BoardFilter, card: CardView | undefined): boolean => card !== undefined && (filter === 'all' || card.status === filter);

/** The board with only the cards the filter shows; every column stays, empty or not. */
export function filterCards(board: BoardView, filter: BoardFilter): BoardView {
  if (filter === 'all') return board;
  return { ...board, columns: board.columns.map((column) => ({ ...column, cardIds: column.cardIds.filter((id) => shows(filter, board.cards[id])) })) };
}

export function filterCounts(board: BoardView): Record<BoardFilter, number> {
  const ids = board.columns.flatMap((column) => column.cardIds);
  const count = (filter: BoardFilter) => ids.filter((id) => shows(filter, board.cards[id])).length;
  return { all: count('all'), 'needs-you': count('needs-you'), working: count('working'), unread: count('unread') };
}

const CHIP_TEXT: Record<ChipTone, string> = { 'needs-you': 'Needs you', working: 'Working', unread: 'Unread', idle: 'Idle', stopped: 'Stopped' };

export const statusChip = (card: CardView): { text: string; tone: ChipTone } => ({ text: CHIP_TEXT[card.status], tone: card.status });

function locate(board: BoardView, cardId: string): { column: number; index: number } | null {
  for (let column = 0; column < board.columns.length; column += 1) {
    const index = board.columns[column]!.cardIds.indexOf(cardId);
    if (index >= 0) return { column, index };
  }
  return null;
}

/** Where an arrow takes a picked-up card: one place up or down, or the next column at the same index clamped to its end; null at an edge. */
export function keyboardMove(board: BoardView, cardId: string, key: ArrowKey): CardPlace | null {
  const at = locate(board, cardId);
  if (!at) return null;
  const column = board.columns[at.column]!;
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    const toIndex = at.index + (key === 'ArrowUp' ? -1 : 1);
    return toIndex < 0 || toIndex >= column.cardIds.length ? null : { columnId: column.id, toIndex };
  }
  const next = board.columns[at.column + (key === 'ArrowLeft' ? -1 : 1)];
  return next ? { columnId: next.id, toIndex: Math.min(at.index, next.cardIds.length) } : null;
}

/** The card an arrow moves focus to: the one above or below, or in the nearest column that has cards, at the same row or its last. */
export function neighbourCard(board: BoardView, cardId: string, key: ArrowKey): string | null {
  const at = locate(board, cardId);
  if (!at) return null;
  if (key === 'ArrowUp' || key === 'ArrowDown') return board.columns[at.column]!.cardIds[at.index + (key === 'ArrowUp' ? -1 : 1)] ?? null;
  const step = key === 'ArrowLeft' ? -1 : 1;
  for (let column = at.column + step; column >= 0 && column < board.columns.length; column += step) {
    const ids = board.columns[column]!.cardIds;
    if (ids.length > 0) return ids[Math.min(at.index, ids.length - 1)]!;
  }
  return null;
}

/** The board after a move, as the core will apply it: the card leaves its column and enters the target at the index, clamped. */
export function moveCardIn(board: BoardView, cardId: string, place: CardPlace): BoardView {
  if (!locate(board, cardId) || !board.columns.some((column) => column.id === place.columnId)) return board;
  return {
    ...board,
    columns: board.columns.map((column) => {
      const ids = column.cardIds.filter((id) => id !== cardId);
      if (column.id === place.columnId) ids.splice(Math.max(0, Math.min(place.toIndex, ids.length)), 0, cardId);
      return ids.length === column.cardIds.length && ids.every((id, index) => id === column.cardIds[index]) ? column : { ...column, cardIds: ids };
    }),
  };
}

export function placeOf(board: BoardView, cardId: string): CardPlace | null {
  const at = locate(board, cardId);
  return at ? { columnId: board.columns[at.column]!.id, toIndex: at.index } : null;
}
