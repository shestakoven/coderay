import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CardRecord } from '@ide/protocol';
import { BoardError, BoardStore } from '../../src/board/board-store';
import { tempDir } from '../helpers';

function setup() {
  const path = join(tempDir('ide-board-'), 'board.json');
  let n = 0;
  const open = () => new BoardStore({ path, now: () => 1_000, newId: () => `id${++n}` });
  return { path, open, store: open() };
}

// A board file with empty columns whose id is the given letter.
function seed(path: string, ids: string[]): void {
  const columns = ids.map((id) => ({ id, name: `Column ${id}`, cardIds: [] }));
  writeFileSync(path, JSON.stringify({ version: 1, columns, cards: {} }));
}

const input = (title: string): Omit<CardRecord, 'id' | 'createdAt'> => ({
  title, titleSource: 'default', engine: 'claude', accountId: null, model: null, permission: 'cli', engineSessionId: null,
});

const order = (store: BoardStore, columnId: string): string[] => store.read().columns.find((c) => c.id === columnId)!.cardIds;

describe('BoardStore', () => {
  it('starts with the default columns', () => {
    const board = setup().store.read();
    expect(board.columns.map((c) => c.name)).toEqual(['To do', 'In progress', 'Review', 'Done']);
    expect(board.columns.map((c) => c.cardIds)).toEqual([[], [], [], []]);
    expect(board.cards).toEqual({});
  });

  it('recovers from a corrupt file', () => {
    const { path, store } = setup();
    writeFileSync(path, '{nope');
    expect(store.read().columns.map((c) => c.name)).toEqual(['To do', 'In progress', 'Review', 'Done']);
    expect(readFileSync(`${path}.broken`, 'utf8')).toBe('{nope');
  });

  it('applies operations to the latest file', () => {
    const { path, open } = setup();
    seed(path, ['a', 'b']);
    const first = open();
    const second = open();
    first.read();
    second.read();
    const card = first.addCard('a', input('Fix login'));
    second.moveCard(card.id, 'b', 0);
    expect(card.createdAt).toBe(1_000);
    expect(first.read().columns.map((c) => c.cardIds)).toEqual([[], [card.id]]);
    expect(first.read().cards[card.id]).toEqual(card);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ version: 1, columns: [{ id: 'a' }, { id: 'b' }], cards: { [card.id]: { title: 'Fix login' } } });
  });

  it('moves a card within and across columns', () => {
    const { path, store } = setup();
    seed(path, ['a', 'b']);
    for (const title of ['one', 'two', 'three']) store.addCard('a', input(title));
    const other = store.addCard('b', input('other'));
    const [first, second, third] = order(store, 'a');

    store.moveCard(third!, 'a', 0);
    expect(order(store, 'a')).toEqual([third, first, second]);

    store.moveCard(first!, 'b', 99);
    expect(order(store, 'a')).toEqual([third, second]);
    expect(order(store, 'b')).toEqual([other.id, first]);
  });

  it('deleting a column keeps its cards', () => {
    const { path, store } = setup();
    seed(path, ['a', 'b', 'c']);
    const left = store.addCard('a', input('left'));
    const mid1 = store.addCard('b', input('mid 1'));
    const mid2 = store.addCard('b', input('mid 2'));
    const right = store.addCard('c', input('right'));
    const [m1, m2] = order(store, 'b');

    store.deleteColumn('b');
    expect(store.read().columns.map((c) => c.id)).toEqual(['a', 'c']);
    expect(order(store, 'a')).toEqual([left.id, m1, m2]);
    expect(new Set([m1, m2])).toEqual(new Set([mid1.id, mid2.id]));

    store.deleteColumn('a');
    expect(store.read().columns.map((c) => c.id)).toEqual(['c']);
    expect(order(store, 'c')).toEqual([right.id, left.id, m1, m2]);
    expect(Object.keys(store.read().cards).sort()).toEqual([left.id, mid1.id, mid2.id, right.id].sort());

    expect(() => store.deleteColumn('c')).toThrow(BoardError);
    expect(store.read().columns.map((c) => c.id)).toEqual(['c']);
    expect(order(store, 'c')).toHaveLength(4);
  });

  it('refuses bad names and titles', () => {
    const { path, store } = setup();
    seed(path, ['a']);

    expect(() => store.addColumn('')).toThrow(BoardError);
    expect(() => store.addColumn('   ')).toThrow(BoardError);
    expect(() => store.addColumn('x'.repeat(41))).toThrow(BoardError);
    expect(() => store.renameColumn('a', '')).toThrow(BoardError);
    expect(() => store.renameColumn('a', 'x'.repeat(41))).toThrow(BoardError);
    expect(store.read().columns.map((c) => c.name)).toEqual(['Column a']);

    const trimmed = store.addColumn('  Backlog  ');
    const longest = store.addColumn('y'.repeat(40));
    expect(store.read().columns.find((c) => c.id === trimmed)!.name).toBe('Backlog');
    expect(store.read().columns.find((c) => c.id === longest)!.name).toBe('y'.repeat(40));

    const card = store.addCard('a', input('Fix login'));
    expect(() => store.updateCard(card.id, { title: 'z'.repeat(81), titleSource: 'owner' })).toThrow(BoardError);
    expect(() => store.updateCard(card.id, { title: '  ', titleSource: 'owner' })).toThrow(BoardError);
    expect(store.read().cards[card.id]!.title).toBe('Fix login');
    expect(store.updateCard(card.id, { title: 'z'.repeat(80), titleSource: 'owner' }).title).toBe('z'.repeat(80));

    const cut = store.updateCard(card.id, { title: 'p'.repeat(200), titleSource: 'prompt' });
    expect(cut.title).toBe(`${'p'.repeat(79)}…`);
    expect(cut.title).toHaveLength(80);
    expect(store.read().cards[card.id]).toMatchObject({ title: `${'p'.repeat(79)}…`, titleSource: 'prompt' });
    expect(store.updateCard(card.id, { title: 'Fix the login\nthen add tests', titleSource: 'prompt' }).title).toBe('Fix the login');
  });
});
