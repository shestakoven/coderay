import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardClientMessage } from '@ide/protocol';
import { BoardScreen } from '../src/board/BoardScreen';
import { board } from './board-fixtures';
import { descendants, mountTree, textOf, type Host } from './fake-tree';

// The UI tests have no DOM, so React's hooks are replaced by ./fake-tree and the screen's host elements are read and driven directly.
// Contract the screen keeps for them: a column is an element with data-column-id, a card one with data-card-id (it keeps it while picked up),
// and the column menu is a button with aria-haspopup that opens an element with role="menu" holding role="menuitem" elements.
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const noop = () => undefined;

beforeEach(() => {
  vi.stubGlobal('window', {
    addEventListener: noop, removeEventListener: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('document', { addEventListener: noop, removeEventListener: noop, activeElement: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function mountBoard() {
  const send = vi.fn<(message: BoardClientMessage) => void>();
  const onOpen = vi.fn<(cardId: string) => void>();
  const onNewSession = vi.fn<(columnId: string) => void>();
  const screen = mountTree(<BoardScreen board={board()} send={send} onOpen={onOpen} onNewSession={onNewSession} />);
  const column = (id: string): Host => screen.find((host) => host.props['data-column-id'] === id)!;
  const card = (id: string): Host => screen.find((host) => host.props['data-card-id'] === id)!;
  return { screen, send, onOpen, onNewSession, column, card };
}

const isMenuTrigger = (host: Host) => host.props['aria-haspopup'] !== undefined && host.props['aria-haspopup'] !== false && host.props['aria-haspopup'] !== 'false';

/** A fresh board with the menu of one column open. */
function openMenu(columnId: string) {
  const mounted = mountBoard();
  mounted.screen.fire(descendants(mounted.column(columnId)).find(isMenuTrigger)!, 'onClick');
  const item = (label: string): Host => mounted.screen.all((host) => host.props.role === 'menuitem').find((entry) => textOf(entry) === label)!;
  return { ...mounted, item };
}

describe('BoardScreen', () => {
  it('renames a column in place', () => {
    const { screen, send, column } = mountBoard();
    const inColumn = (match: (host: Host) => boolean) => [column('col-progress'), ...descendants(column('col-progress'))].find(match);
    const input = () => inColumn((host) => host.tag === 'input');
    const startRename = () => screen.fire(inColumn((host) => typeof host.props.onDoubleClick === 'function')!, 'onDoubleClick');

    expect(input()).toBeUndefined();
    startRename();
    expect(input()?.props.value ?? input()?.props.defaultValue).toBe('In progress');
    screen.type(input()!, 'Doing');
    screen.fire(input()!, 'onKeyDown', { key: 'Enter' });
    expect(send.mock.calls).toEqual([[{ type: 'board.column.rename', columnId: 'col-progress', name: 'Doing' }]]);
    expect(input()).toBeUndefined();

    startRename();
    screen.type(input()!, 'Nope');
    screen.fire(input()!, 'onKeyDown', { key: 'Escape' });
    expect([send.mock.calls.length, input(), textOf(column('col-progress')).includes('In progress')]).toEqual([1, undefined, true]);
  });

  it('deletes a column from its menu', () => {
    const { screen, send, column } = mountBoard();
    const menus = () => screen.all((host) => host.props.role === 'menu');
    const items = () => screen.all((host) => host.props.role === 'menuitem');
    const trigger = descendants(column('col-review')).find(isMenuTrigger)!;

    expect(menus()).toHaveLength(0);
    screen.fire(trigger, 'onClick');
    expect([menus().length, items().map(textOf)]).toEqual([1, ['Rename', 'Move left', 'Move right', 'Delete']]);
    screen.fire(items().find((item) => textOf(item) === 'Delete')!, 'onClick');
    expect(send.mock.calls).toEqual([[{ type: 'board.column.delete', columnId: 'col-review' }]]);
    expect(menus()).toHaveLength(0);
  });

  it('moves a card with the keyboard', () => {
    const { screen, send, onOpen, card } = mountBoard();
    const press = (key: string) => screen.fire(card('t2'), 'onKeyDown', { key });

    // t2 sits second in To do: right lands second in In progress (clamped to its one card), right again in the empty Review, left back to In progress at the top.
    const pressed = [' ', 'ArrowRight', 'ArrowRight', 'ArrowLeft'].map((key) => press(key).prevented);
    expect([pressed, send.mock.calls.length]).toEqual([[true, true, true, true], 0]);
    press('Enter');
    expect(send.mock.calls).toEqual([[{ type: 'board.card.move', cardId: 't2', columnId: 'col-progress', toIndex: 0 }]]);
    expect(onOpen).not.toHaveBeenCalled();
    press('Enter');
    expect(onOpen.mock.calls).toEqual([['t2']]);
  });

  it('moves a card down a column one place per arrow', () => {
    const { screen, send, card } = mountBoard();
    for (const key of [' ', 'ArrowDown', 'ArrowDown', 'Enter']) screen.fire(card('t1'), 'onKeyDown', { key });
    expect(send.mock.calls).toEqual([[{ type: 'board.card.move', cardId: 't1', columnId: 'col-todo', toIndex: 2 }]]);
  });

  it('cancels a pick-up on Escape and sends nothing for a card dropped where it was', () => {
    const { screen, send, onOpen, card } = mountBoard();
    const press = (key: string) => screen.fire(card('t2'), 'onKeyDown', { key });
    for (const key of [' ', 'ArrowRight', 'Escape', 'Enter']) press(key);
    expect([send.mock.calls.length, onOpen.mock.calls]).toEqual([0, [['t2']]]);
    for (const key of [' ', 'Enter']) press(key);
    expect([send.mock.calls.length, onOpen.mock.calls.length]).toEqual([0, 1]);
  });

  it('opens a card on Enter', () => {
    const { screen, onOpen, card } = mountBoard();
    screen.fire(card('p1'), 'onKeyDown', { key: 'Enter' });
    expect(onOpen.mock.calls).toEqual([['p1']]);
  });

  it('moves or renames a column from its menu, and not past the ends', () => {
    const left = openMenu('col-progress');
    left.screen.fire(left.item('Move left'), 'onClick');
    const right = openMenu('col-progress');
    right.screen.fire(right.item('Move right'), 'onClick');
    expect([left.send.mock.calls, right.send.mock.calls]).toEqual([
      [[{ type: 'board.column.move', columnId: 'col-progress', toIndex: 0 }]], [[{ type: 'board.column.move', columnId: 'col-progress', toIndex: 2 }]],
    ]);
    expect([openMenu('col-todo').item('Move left').props.disabled, openMenu('col-done').item('Move right').props.disabled, Boolean(openMenu('col-progress').item('Move left').props.disabled)]).toEqual([true, true, false]);

    const rename = openMenu('col-progress');
    rename.screen.fire(rename.item('Rename'), 'onClick');
    expect(rename.screen.find((host) => host.tag === 'input')?.props.value).toBe('In progress');
  });

  it('renames the focused column with Enter or F2', () => {
    for (const key of ['Enter', 'F2']) {
      const { screen, column } = mountBoard();
      screen.fire([column('col-progress'), ...descendants(column('col-progress'))].find((host) => typeof host.props.onDoubleClick === 'function')!, 'onKeyDown', { key });
      expect([key, screen.all((host) => host.tag === 'input').length]).toEqual([key, 1]);
    }
  });

  it('starts a session in the column whose button was pressed', () => {
    const { screen, onNewSession, column } = mountBoard();
    const add = descendants(column('col-progress')).find((host) => host.tag === 'button' && textOf(host).trim() === 'New session')!;
    screen.fire(add, 'onClick');
    expect(onNewSession.mock.calls).toEqual([['col-progress']]);
  });

  it('shows only the cards of the chosen filter and keeps every column', () => {
    const { screen } = mountBoard();
    const ids = () => screen.all((host) => host.props['data-card-id'] !== undefined).map((host) => host.props['data-card-id']);
    const columns = () => screen.all((host) => host.props['data-column-id'] !== undefined).length;
    expect([ids(), columns()]).toEqual([['t1', 't2', 't3', 'p1', 'd1', 'd2'], 4]);
    screen.fire(screen.find((host) => host.tag === 'button' && textOf(host).startsWith('Working'))!, 'onClick');
    expect([ids(), columns()]).toEqual([['p1', 'd2'], 4]);
  });
});
