import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync } from 'node:fs';
import { DEFAULT_COLUMNS, isTagColor, MAX_CARD_TITLE, MAX_CARDS, MAX_COLUMN_NAME, MAX_COLUMNS } from '@ide/protocol';
import type { BoardColumn, CardRecord, TitleSource } from '@ide/protocol';
import { isRecord, parseJson } from '../json';
import { writeFileNoFollow } from '../mcp/config';

export class BoardError extends Error {}

export interface StoredBoard {
  columns: BoardColumn[];
  cards: Record<string, CardRecord>;
}

interface Options {
  path: string;
  now?: () => number;
  newId?: () => string;
}

type CardPatch = Partial<Pick<CardRecord, 'title' | 'titleSource' | 'engineSessionId' | 'workTop' | 'accountId' | 'color'>>;

const FILE_VERSION = 1;
const PRIVATE_FILE_MODE = 0o600;
const HIGH_SURROGATE = /[\ud800-\udbff]/;

const clamp = (index: number, max: number): number => Math.min(Math.max(Math.trunc(index) || 0, 0), max);

function parseBoard(value: unknown): StoredBoard | null {
  if (!isRecord(value) || value.version !== FILE_VERSION || !Array.isArray(value.columns) || !isRecord(value.cards)) return null;
  const columns = value.columns as unknown[];
  const sound = columns.length > 0 && columns.every((c) =>
    isRecord(c) && typeof c.id === 'string' && typeof c.name === 'string' && Array.isArray(c.cardIds) && c.cardIds.every((id) => typeof id === 'string'));
  if (!sound || !Object.values(value.cards).every((c) => isRecord(c) && typeof c.id === 'string' && typeof c.title === 'string')) return null;
  const cards = Object.fromEntries(Object.entries(value.cards).map(([id, card]) => {
    const { color, ...stored } = card as CardRecord;
    return [id, { ...stored, workTop: typeof stored.workTop === 'string' ? stored.workTop : null, ...(isTagColor(color) ? { color } : {}) }];
  }));
  return { columns: columns as BoardColumn[], cards };
}

function columnName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '' || trimmed.length > MAX_COLUMN_NAME) throw new BoardError(`A column name must be 1 to ${MAX_COLUMN_NAME} characters.`);
  return trimmed;
}

function cardTitle(title: string, source: TitleSource): string {
  const text = (source === 'prompt' ? (title.split(/\r?\n/, 1)[0] ?? '') : title).trim();
  if (text === '') throw new BoardError('A card title cannot be empty.');
  if (text.length <= MAX_CARD_TITLE) return text;
  if (source !== 'prompt') throw new BoardError(`A card title must be at most ${MAX_CARD_TITLE} characters.`);
  const end = HIGH_SURROGATE.test(text[MAX_CARD_TITLE - 2] ?? '') ? MAX_CARD_TITLE - 2 : MAX_CARD_TITLE - 1;
  return `${text.slice(0, end)}…`;
}

function columnOf(board: StoredBoard, columnId: string): BoardColumn {
  const column = board.columns.find((c) => c.id === columnId);
  if (column === undefined) throw new BoardError('That column no longer exists.');
  return column;
}

function cardOf(board: StoredBoard, cardId: string): CardRecord {
  const card = Object.hasOwn(board.cards, cardId) ? board.cards[cardId] : undefined;
  if (card === undefined) throw new BoardError('That card no longer exists.');
  return card;
}

function detach(board: StoredBoard, cardId: string): void {
  for (const column of board.columns) column.cardIds = column.cardIds.filter((id) => id !== cardId);
}

export class BoardStore {
  private readonly path: string;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(options: Options) {
    this.path = options.path;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => randomUUID().replaceAll('-', '').slice(0, 16));
  }

  read(): StoredBoard {
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return this.reset();
    }
    const board = parseBoard(parseJson(text));
    if (board !== null) return board;
    renameSync(this.path, `${this.path}.broken`);
    return this.reset();
  }

  addColumn(name: string): string {
    const text = columnName(name);
    const id = this.newId();
    this.change((board) => {
      if (board.columns.length >= MAX_COLUMNS) throw new BoardError(`A board has at most ${MAX_COLUMNS} columns.`);
      board.columns.push({ id, name: text, cardIds: [] });
    });
    return id;
  }

  renameColumn(columnId: string, name: string): void {
    const text = columnName(name);
    this.change((board) => { columnOf(board, columnId).name = text; });
  }

  moveColumn(columnId: string, toIndex: number): void {
    this.change((board) => {
      const column = columnOf(board, columnId);
      board.columns = board.columns.filter((c) => c !== column);
      board.columns.splice(clamp(toIndex, board.columns.length), 0, column);
    });
  }

  deleteColumn(columnId: string): void {
    this.change((board) => {
      const column = columnOf(board, columnId);
      if (board.columns.length === 1) throw new BoardError('The last column cannot be deleted.');
      const at = board.columns.indexOf(column);
      const heir = board.columns[at === 0 ? 1 : at - 1]!;
      heir.cardIds.push(...column.cardIds);
      board.columns.splice(at, 1);
    });
  }

  addCard(columnId: string, card: Omit<CardRecord, 'id' | 'createdAt' | 'workTop'>): CardRecord {
    const record: CardRecord = { ...card, workTop: null, title: cardTitle(card.title, card.titleSource), id: this.newId(), createdAt: this.now() };
    this.change((board) => {
      const column = columnOf(board, columnId);
      if (Object.keys(board.cards).length >= MAX_CARDS) throw new BoardError(`A board has at most ${MAX_CARDS} cards.`);
      board.cards[record.id] = record;
      column.cardIds.push(record.id);
    });
    return record;
  }

  updateCard(cardId: string, patch: CardPatch): CardRecord {
    return this.change((board) => {
      const card = cardOf(board, cardId);
      const titleSource = patch.titleSource ?? card.titleSource;
      const title = patch.title === undefined ? card.title : cardTitle(patch.title, titleSource);
      const engineSessionId = patch.engineSessionId === undefined ? card.engineSessionId : patch.engineSessionId;
      const workTop = patch.workTop === undefined ? card.workTop : patch.workTop;
      const accountId = patch.accountId === undefined ? card.accountId : patch.accountId;
      const updated: CardRecord = { ...card, title, titleSource, engineSessionId, workTop, accountId };
      if (patch.color === null) delete updated.color;
      else if (patch.color !== undefined) updated.color = patch.color;
      board.cards[cardId] = updated;
      return updated;
    });
  }

  moveCard(cardId: string, columnId: string, toIndex: number): void {
    this.change((board) => {
      cardOf(board, cardId);
      const target = columnOf(board, columnId);
      detach(board, cardId);
      target.cardIds.splice(clamp(toIndex, target.cardIds.length), 0, cardId);
    });
  }

  deleteCard(cardId: string): void {
    this.change((board) => {
      cardOf(board, cardId);
      detach(board, cardId);
      delete board.cards[cardId];
    });
  }

  private change<T>(apply: (board: StoredBoard) => T): T {
    const board = this.read();
    const result = apply(board);
    this.write(board);
    return result;
  }

  private reset(): StoredBoard {
    const board: StoredBoard = { columns: DEFAULT_COLUMNS.map((name) => ({ id: this.newId(), name, cardIds: [] })), cards: {} };
    this.write(board);
    return board;
  }

  private write(board: StoredBoard): void {
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileNoFollow(temp, `${JSON.stringify({ version: FILE_VERSION, ...board }, null, 2)}\n`, PRIVATE_FILE_MODE);
    renameSync(temp, this.path);
  }
}
