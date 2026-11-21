import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MAX_CARD_TITLE, MAX_COLUMN_NAME, type BoardClientMessage, type CardEngine } from '@ide/protocol';
import { parseClientMessage } from '../../src/server/client-messages';

const parse = (value: unknown) => parseClientMessage(JSON.stringify(value));
const CARD = '0123456789abcdef';
const COLUMN = 'fedcba9876543210';
const ACCOUNT = randomUUID();

const VALID: BoardClientMessage[] = [
  { type: 'board.column.add', name: 'Backlog' },
  { type: 'board.column.rename', columnId: COLUMN, name: 'Doing' },
  { type: 'board.column.move', columnId: COLUMN, toIndex: 2 },
  { type: 'board.column.delete', columnId: COLUMN },
  { type: 'board.card.move', cardId: CARD, columnId: COLUMN, toIndex: 0 },
  { type: 'board.card.rename', cardId: CARD, title: 'Fix the login' },
  { type: 'board.card.delete', cardId: CARD },
  { type: 'board.card.seen', cardId: CARD },
  { type: 'board.session.new', requestId: 'req-1', columnId: COLUMN, engine: 'claude', accountId: ACCOUNT, model: 'sonnet', cols: 120, rows: 30 },
  { type: 'board.session.resume', requestId: 'req-2', cardId: CARD, cols: 120, rows: 30 },
  { type: 'board.session.restart', requestId: 'req-4', cardId: CARD, cols: 120, rows: 30 },
  { type: 'board.session.switch-account', requestId: 'req-5', cardId: CARD, accountId: ACCOUNT, cols: 120, rows: 30 },
  { type: 'board.session.switch-account', requestId: 'req-6', cardId: CARD, accountId: null, cols: 120, rows: 30 },
  { type: 'board.session.stop', cardId: CARD },
  { type: 'launch.settings.save', requestId: 'req-3', level: 'project', settings: { permission: 'edits', defaultAccounts: { claude: ACCOUNT, codex: null } } },
];

const NEW_SESSION = { type: 'board.session.new', requestId: 'req-1', columnId: COLUMN, engine: 'claude', accountId: null, model: null, cols: 80, rows: 24 };

describe('parseClientMessage board messages', () => {
  it.each(VALID.map((message) => [message.type, message] as const))('accepts %s', (_type, message) => {
    expect(parse(message)).toEqual(message);
  });

  it('keeps a null account (System) and a null model as sent', () => {
    expect(parse(NEW_SESSION)).toEqual(NEW_SESSION);
  });

  it.each<CardEngine>(['claude', 'codex', 'opencode', 'shell'])('accepts the %s engine for a new session', (engine) => {
    expect(parse({ ...NEW_SESSION, engine })).toEqual({ ...NEW_SESSION, engine });
  });

  it('accepts a column name of the longest allowed length', () => {
    const name = 'n'.repeat(MAX_COLUMN_NAME);
    expect(parse({ type: 'board.column.add', name })).toEqual({ type: 'board.column.add', name });
  });

  it('drops unknown extra fields', () => {
    expect(parse({ type: 'board.card.rename', cardId: CARD, title: 'Fix', extra: 1 })).toEqual({ type: 'board.card.rename', cardId: CARD, title: 'Fix' });
  });

  it('board.session.reload parses like resume and refuses a bad card id or size', () => {
    const reload = { type: 'board.session.reload', requestId: 'req-7', cardId: CARD, cols: 120, rows: 30 };
    const resume = { ...reload, type: 'board.session.resume' };
    expect(parse(reload)).toEqual(reload);
    expect(parse({ ...reload, extra: 1 })).toEqual(reload);

    const bad = [
      { cardId: undefined }, { cardId: '' }, { cardId: 'x'.repeat(101) }, { cardId: 7 },
      { cols: 0 }, { cols: -1 }, { cols: 1.5 }, { cols: '120' }, { cols: undefined },
      { rows: 0 }, { rows: -1 }, { rows: 1.5 }, { rows: '30' }, { rows: undefined },
    ];
    for (const change of bad) {
      expect(parse({ ...reload, ...change }), JSON.stringify(change)).toBeNull();
      expect(parse({ ...resume, ...change }), JSON.stringify(change)).toBeNull();
    }
  });

  const OUT_OF_RANGE: [string, unknown][] = [
    ['a column name of 41 characters', { type: 'board.column.add', name: 'n'.repeat(MAX_COLUMN_NAME + 1) }],
    ['a renamed column of 41 characters', { type: 'board.column.rename', columnId: COLUMN, name: 'n'.repeat(MAX_COLUMN_NAME + 1) }],
    ['a card title of 81 characters', { type: 'board.card.rename', cardId: CARD, title: 't'.repeat(MAX_CARD_TITLE + 1) }],
    ['a negative column index', { type: 'board.column.move', columnId: COLUMN, toIndex: -1 }],
    ['a negative card index', { type: 'board.card.move', cardId: CARD, columnId: COLUMN, toIndex: -1 }],
    ['the gemini engine', { ...NEW_SESSION, engine: 'gemini' }],
    ['zero columns for a new session', { ...NEW_SESSION, cols: 0 }],
    ['zero rows for a new session', { ...NEW_SESSION, rows: 0 }],
    ['zero columns for a resume', { type: 'board.session.resume', requestId: 'req-2', cardId: CARD, cols: 0, rows: 30 }],
    ['an account id that is not an account id for a switch', { type: 'board.session.switch-account', requestId: 'req-5', cardId: CARD, accountId: 'not-an-account', cols: 120, rows: 30 }],
    ['no account field for a switch', { type: 'board.session.switch-account', requestId: 'req-5', cardId: CARD, cols: 120, rows: 30 }],
    ['zero rows for a switch', { type: 'board.session.switch-account', requestId: 'req-5', cardId: CARD, accountId: null, cols: 120, rows: 0 }],
    ['an unknown launch settings level', { type: 'launch.settings.save', requestId: 'req-3', level: 'user', settings: {} }],
    ['an unknown permission in the launch settings', { type: 'launch.settings.save', requestId: 'req-3', level: 'ide', settings: { permission: 'sudo' } }],
  ];

  it.each(OUT_OF_RANGE)('rejects %s', (_name, message) => {
    expect(parse(message)).toBeNull();
  });

  it('rejects every board message with its fields missing', () => {
    expect(VALID.map((message) => parse({ type: message.type }))).toEqual(VALID.map(() => null));
  });
});

describe('parseClientMessage board.card.color', () => {
  it('parses board.card.color with a colour and with null', () => {
    for (const color of ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'violet', 'pink', null]) {
      expect(parse({ type: 'board.card.color', cardId: CARD, color })).toEqual({ type: 'board.card.color', cardId: CARD, color });
    }
  });

  it('rejects board.card.color with an unknown colour', () => {
    for (const color of ['purple', 'Red', '', 7, ['red'], undefined]) {
      expect(parse({ type: 'board.card.color', cardId: CARD, color })).toBeNull();
    }
    for (const cardId of ['', 'x'.repeat(101), undefined]) expect(parse({ type: 'board.card.color', cardId, color: 'red' })).toBeNull();
  });
});

describe('parseClientMessage terminal messages for a card id', () => {
  // main.ts refuses them for board cards; the parser knows nothing of cards.
  it('still parses terminal.open and terminal.close', () => {
    expect(parse({ type: 'terminal.open', id: CARD, cols: 80, rows: 24 })).toEqual({ type: 'terminal.open', id: CARD, cols: 80, rows: 24 });
    expect(parse({ type: 'terminal.close', id: CARD })).toEqual({ type: 'terminal.close', id: CARD });
  });
});
