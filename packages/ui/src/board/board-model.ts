import { ENGINE_NAMES as PRODUCT_NAMES, type BoardView, type CardControl, type CardEngine, type CardView, type ModelInfo } from '@ide/protocol';
import { modelLabel } from '../chat/chats';

/** The size a session switched to another account starts at, until its terminal is shown and fits. */
export const SWITCH_SIZE = { cols: 80, rows: 24 };

/** Engine names as the products spell them, on cards, in the session header and in the New session dialog. */
export const ENGINE_NAMES: Record<CardEngine, string> = { ...PRODUCT_NAMES, shell: 'Terminal' };

/** The board with an agent card still titled by default named as its product ("Claude", not the engine id); a shell keeps its own default. */
export function withProductTitles(board: BoardView): BoardView {
  if (!Object.values(board.cards).some((card) => card.titleSource === 'default' && card.engine !== 'shell')) return board;
  const cards = Object.fromEntries(
    Object.entries(board.cards).map(([id, card]) => [id, card.titleSource === 'default' && card.engine !== 'shell' ? { ...card, title: ENGINE_NAMES[card.engine] } : card]),
  );
  return { ...board, cards };
}

export type BoardFilter = 'all' | 'needs-you' | 'working' | 'unread';

export type ArrowKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';

export type ChipTone = 'needs-you' | 'working' | 'unread' | 'idle' | 'stopped' | 'failed' | 'warn' | 'plan';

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

/** The line a filter that matches nothing shows in place of the columns. */
export const FILTER_EMPTY: Record<Exclude<BoardFilter, 'all'>, string> = {
  'needs-you': 'No sessions need you',
  working: 'No sessions are working',
  unread: 'Nothing unread',
};

export function filterCounts(board: BoardView): Record<BoardFilter, number> {
  const ids = board.columns.flatMap((column) => column.cardIds);
  const count = (filter: BoardFilter) => ids.filter((id) => shows(filter, board.cards[id])).length;
  return { all: count('all'), 'needs-you': count('needs-you'), working: count('working'), unread: count('unread') };
}

const CHIP_TEXT: Record<CardView['status'], string> = { 'needs-you': 'Needs you', working: 'Working', unread: 'Unread', idle: 'Idle', stopped: 'Stopped', failed: 'Failed' };

/** The card's one chip: an ended session says so first, then a plan or review waiting for the owner, then the status, then a plan approved and not yet reviewed. */
export function statusChip(card: CardView): { text: string; tone: ChipTone } {
  const { status, control: { plan, review } } = card;
  if (status === 'failed' || status === 'stopped') return { text: CHIP_TEXT[status], tone: status };
  const reviewWaits = review?.source === 'agent' && review.status === 'pending';
  if (plan?.status === 'pending' && (!reviewWaits || plan.proposedAt >= review.computedAt)) {
    return plan.editedBeforeAnswer.length > 0 ? { text: 'Edited before your answer', tone: 'warn' } : { text: 'Plan ready · stops by instruction', tone: 'needs-you' };
  }
  if (reviewWaits) return { text: 'Review ready', tone: 'needs-you' };
  const approved = (plan?.status === 'approved' || plan?.status === 'answered') && (review === null || review.computedAt < plan.proposedAt);
  if (approved && (status === 'idle' || status === 'unread')) return { text: 'Plan approved', tone: 'plan' };
  return { text: CHIP_TEXT[status], tone: status };
}

export type CardContext = NonNullable<CardControl['context']>;

export type MetaKind = 'engine' | 'context' | 'branch' | 'account' | 'files' | 'mcp';

/** The context used, in whole percent of the window; a session that used anything shows at least 1%. null when the window is not known. */
export const contextPercent = ({ used, window }: CardContext): number | null => (window === null ? null : Math.min(100, Math.max(1, Math.round((used / window) * 100))));

/** A token count the way claude's /context writes it: 114.6k, 200k, 1M. */
export function compactTokens(count: number): string {
  const trim = (value: number): string => String(Math.round(value * 10) / 10);
  if (count >= 999_950) return `${trim(count / 1_000_000)}M`;
  return count >= 1000 ? `${trim(count / 1000)}k` : String(count);
}

/** The tooltip for the context counts: without a known window, the model the window was not found for. */
export const contextTitle = ({ used, window, model }: CardContext): string =>
  window === null ? (model === undefined ? 'window unknown' : `${model} · window unknown`) : `${compactTokens(used)} of ${compactTokens(window)} tokens`;

/** The context use worth showing: null when it is not known or the session has used nothing yet. */
export function shownContext(card: CardView): CardContext | null {
  const { context } = card.control;
  return context !== null && (context.window === null || context.window > 0) && context.used > 0 ? context : null;
}

/** The card's meta line in DESIGN.md order, each item with what it is; an item not known is left out. */
export function metaItems(card: CardView, models: ModelInfo[], account: string | null): { kind: MetaKind; text: string; title?: string }[] {
  const { filesChanged, mcpConnected } = card.control;
  const context = shownContext(card);
  const engine = ENGINE_NAMES[card.engine];
  const items: { kind: MetaKind; text: string; title?: string }[] = [{ kind: 'engine', text: card.model ? `${engine} · ${modelLabel(card.model, models)}` : engine }];
  if (context !== null) {
    const percent = contextPercent(context);
    items.push({ kind: 'context', text: percent === null ? `${compactTokens(context.used)} tokens` : `${percent}% context`, ...(percent === null ? { title: contextTitle(context) } : {}) });
  }
  const branch = card.workdir?.branch ?? null;
  if (branch) items.push({ kind: 'branch', text: branch });
  if (account) items.push({ kind: 'account', text: account });
  if (filesChanged !== null && filesChanged > 0) items.push({ kind: 'files', text: `${filesChanged} ${filesChanged === 1 ? 'file' : 'files'} changed` });
  if (mcpConnected === false) items.push({ kind: 'mcp', text: 'CodeRay tools not connected' });
  return items;
}

export const metaParts = (card: CardView, models: ModelInfo[], account: string | null): string[] => metaItems(card, models, account).map((item) => item.text);

/** Whether the card's CLI is running: false once it has stopped or failed to start. */
export const isLive = (card: CardView): boolean => card.status !== 'stopped' && card.status !== 'failed';

/** The confirm a card's Delete asks first. */
export const deleteQuestion = (card: CardView): { title: string; body?: string } =>
  isLive(card) ? { title: `Delete "${card.title}"?`, body: 'Its session stops.' } : { title: `Delete "${card.title}"?` };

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

/** The column that takes a deleted column's cards, as the core picks it: the one on its left, or the next one for the first column. */
export function heirOf(board: BoardView, columnId: string): BoardView['columns'][number] | null {
  const at = board.columns.findIndex((column) => column.id === columnId);
  return at < 0 ? null : (board.columns[at === 0 ? 1 : at - 1] ?? null);
}

/** The board after a column delete, as the core will apply it: its cards join the end of the heir's. */
export function withoutColumn(board: BoardView, columnId: string): BoardView {
  const column = board.columns.find((entry) => entry.id === columnId);
  const heir = heirOf(board, columnId);
  if (!column || !heir) return board;
  return {
    ...board,
    columns: board.columns.filter((entry) => entry !== column).map((entry) => (entry === heir ? { ...entry, cardIds: [...entry.cardIds, ...column.cardIds] } : entry)),
  };
}

export function placeOf(board: BoardView, cardId: string): CardPlace | null {
  const at = locate(board, cardId);
  return at ? { columnId: board.columns[at.column]!.id, toIndex: at.index } : null;
}

/**
 * The index on the board for a slot among the cards a filter shows: before the shown card at `shownIndex`, or right after the last shown one.
 * Both lists are one column's cards without the card being moved.
 */
export function insertionIndex(allIds: readonly string[], shownIds: readonly string[], shownIndex: number): number {
  const before = shownIds[shownIndex];
  if (before !== undefined) return Math.max(0, allIds.indexOf(before));
  const last = shownIds[shownIds.length - 1];
  return last === undefined ? 0 : allIds.indexOf(last) + 1;
}

/** keyboardMove over the cards the filter shows, mapped back to a place on the whole board. */
export function filteredMove(board: BoardView, filter: BoardFilter, cardId: string, key: ArrowKey): CardPlace | null {
  const shown = filterCards(board, filter);
  const place = keyboardMove(shown, cardId, key);
  if (!place || filter === 'all') return place;
  const without = (view: BoardView) => (view.columns.find((column) => column.id === place.columnId)?.cardIds ?? []).filter((id) => id !== cardId);
  return { columnId: place.columnId, toIndex: insertionIndex(without(board), without(shown), place.toIndex) };
}
