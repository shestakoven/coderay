import { EMPTY_CONTROL } from '@ide/protocol';
import type { BoardView, CardStatus, CardView } from '@ide/protocol';

export const card = (id: string, status: CardStatus, overrides: Partial<CardView> = {}): CardView => ({
  id, title: `Session ${id}`, titleSource: 'default', engine: 'claude', accountId: null, model: null, permission: 'cli', engineSessionId: null, workTop: null, createdAt: 1, status, workdir: null, failure: null, control: EMPTY_CONTROL, ...overrides,
});

/** Four columns, every status on a card, one empty column in the middle and one card alone in its column. */
export const board = (): BoardView => ({
  columns: [
    { id: 'col-todo', name: 'To do', cardIds: ['t1', 't2', 't3'] },
    { id: 'col-progress', name: 'In progress', cardIds: ['p1'] },
    { id: 'col-review', name: 'Review', cardIds: [] },
    { id: 'col-done', name: 'Done', cardIds: ['d1', 'd2'] },
  ],
  cards: Object.fromEntries(
    [card('t1', 'idle'), card('t2', 'needs-you'), card('t3', 'unread'), card('p1', 'working'), card('d1', 'stopped'), card('d2', 'working')].map((entry) => [entry.id, entry]),
  ),
});
