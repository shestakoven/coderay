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
  const screen = mountTree(<BoardScreen board={board()} send={send} onOpen={onOpen} onNewSession={noop} />);
  const column = (id: string): Host => screen.find((host) => host.props['data-column-id'] === id)!;
  const card = (id: string): Host => screen.find((host) => host.props['data-card-id'] === id)!;
  return { screen, send, onOpen, column, card };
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
    const trigger = descendants(column('col-review')).find((host) => host.props['aria-haspopup'] !== undefined && host.props['aria-haspopup'] !== false && host.props['aria-haspopup'] !== 'false')!;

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
  });

  it('opens a card on Enter', () => {
    const { screen, onOpen, card } = mountBoard();
    screen.fire(card('p1'), 'onKeyDown', { key: 'Enter' });
    expect(onOpen.mock.calls).toEqual([['p1']]);
  });
});
