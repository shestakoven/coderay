import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_CARDS, MAX_COLUMNS } from '@ide/protocol';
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

const input = (title: string): Omit<CardRecord, 'id' | 'createdAt' | 'workTop'> => ({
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

  it('says what went wrong in a sentence the owner can read, without ids', () => {
    const { path, store } = setup();
    seed(path, ['a']);

    expect(() => store.deleteCard('gone')).toThrow(/^That card no longer exists\.$/);
    expect(() => store.addCard('gone', input('x'))).toThrow(/^That column no longer exists\.$/);
    expect(() => store.deleteColumn('a')).toThrow(/^The last column cannot be deleted\.$/);
    expect(() => store.addColumn('')).toThrow(/^A column name must be 1 to 40 characters\.$/);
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
    store.renameColumn('a', '  Inbox  ');
    expect(store.read().columns.map((c) => c.name)).toEqual(['Inbox']);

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

  it('moves a column and clamps negative indexes', () => {
    const { path, store } = setup();
    seed(path, ['a', 'b', 'c']);
    const ids = () => store.read().columns.map((c) => c.id);

    store.moveColumn('c', 0);
    expect(ids()).toEqual(['c', 'a', 'b']);
    store.moveColumn('c', 99);
    expect(ids()).toEqual(['a', 'b', 'c']);
    store.moveColumn('a', -1);
    expect(ids()).toEqual(['a', 'b', 'c']);

    for (const title of ['one', 'two', 'three']) store.addCard('a', input(title));
    const [first, second, third] = order(store, 'a');
    store.moveCard(third!, 'a', -1);
    expect(order(store, 'a')).toEqual([third, first, second]);
  });

  it('deletes a card from its column and the board', () => {
    const { path, store } = setup();
    seed(path, ['a']);
    const keep = store.addCard('a', input('keep'));
    const drop = store.addCard('a', input('drop'));

    store.deleteCard(drop.id);
    expect(order(store, 'a')).toEqual([keep.id]);
    expect(Object.keys(store.read().cards)).toEqual([keep.id]);
  });

  it('enforces the column and card limits', () => {
    const { path, store } = setup();
    seed(path, Array.from({ length: MAX_COLUMNS - 1 }, (_, i) => `c${i}`));
    store.addColumn('Last allowed');
    expect(() => store.addColumn('One too many')).toThrow(BoardError);
    expect(store.read().columns).toHaveLength(MAX_COLUMNS);

    for (let i = 0; i < MAX_CARDS; i++) store.addCard('c0', input(`card ${i}`));
    expect(() => store.addCard('c0', input('one too many'))).toThrow(BoardError);
    expect(Object.keys(store.read().cards)).toHaveLength(MAX_CARDS);
  });

  it('updates the engine session id of a card', () => {
    const { path, store } = setup();
    seed(path, ['a']);
    const card = store.addCard('a', input('Fix login'));

    expect(store.updateCard(card.id, { engineSessionId: 'session-1' })).toEqual({ ...card, engineSessionId: 'session-1' });
    expect(store.read().cards[card.id]).toEqual({ ...card, engineSessionId: 'session-1' });
    expect(store.updateCard(card.id, { engineSessionId: null }).engineSessionId).toBeNull();
  });

  it('writes the board file readable only by its owner and leaves no temporary file', () => {
    const { path, store } = setup();
    store.addColumn('Backlog');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(path))).toEqual(['board.json']);
  });

  describe('card colour', () => {
    const storedCard = (path: string, id: string): Record<string, unknown> => (JSON.parse(readFileSync(path, 'utf8')) as { cards: Record<string, Record<string, unknown>> }).cards[id]!;

    it('a card colour is saved and loads again', () => {
      const { path, open, store } = setup();
      seed(path, ['a']);
      const card = store.addCard('a', input('Fix login'));

      expect(store.updateCard(card.id, { color: 'teal' }).color).toBe('teal');
      expect(storedCard(path, card.id).color).toBe('teal');
      expect(open().read().cards[card.id]).toEqual({ ...card, color: 'teal' });
    });

    it('clearing a card colour with null removes it', () => {
      const { path, open, store } = setup();
      seed(path, ['a']);
      const card = store.addCard('a', input('Fix login'));
      expect(store.updateCard(card.id, { color: 'teal' }).color).toBe('teal');

      expect(store.updateCard(card.id, { color: null }).color ?? null).toBeNull();
      expect(storedCard(path, card.id).color ?? null).toBeNull();
      expect(open().read().cards[card.id]).toMatchObject({ title: 'Fix login', engine: 'claude' });
      expect(open().read().cards[card.id]!.color ?? null).toBeNull();
    });

    it('a card colour survives other card patches', () => {
      const { path, open, store } = setup();
      seed(path, ['a']);
      const card = store.addCard('a', input('Fix login'));
      store.updateCard(card.id, { color: 'violet' });

      for (const patch of [{ title: 'Renamed', titleSource: 'owner' as const }, { engineSessionId: 'session-1' }, { workTop: '/w/top' }]) {
        expect(store.updateCard(card.id, patch).color).toBe('violet');
        expect(open().read().cards[card.id]!.color).toBe('violet');
      }
      expect(open().read().cards[card.id]).toMatchObject({ title: 'Renamed', engineSessionId: 'session-1', workTop: '/w/top', color: 'violet' });
    });

    it('a board file with an unknown card colour loads the card without a colour', () => {
      const { path, open, store } = setup();
      seed(path, ['a']);
      const odd = store.addCard('a', input('Odd'));
      const fine = store.addCard('a', input('Fine'));
      store.updateCard(fine.id, { color: 'blue' });
      const file = JSON.parse(readFileSync(path, 'utf8')) as { cards: Record<string, Record<string, unknown>> };
      file.cards[odd.id]!.color = 'purple';
      writeFileSync(path, JSON.stringify(file));

      const board = open().read();
      expect(Object.keys(board.cards).sort()).toEqual([odd.id, fine.id].sort());
      expect(board.cards[odd.id]).toMatchObject({ title: 'Odd' });
      expect(board.cards[odd.id]!.color ?? null).toBeNull();
      expect(board.cards[fine.id]!.color).toBe('blue');
      expect(order(open(), 'a')).toEqual([odd.id, fine.id]);
      expect(readdirSync(dirname(path))).toEqual(['board.json']);
    });
  });
});
