import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardClientMessage, BoardView, CardView, EngineAccountsView, ModelInfo } from '@ide/protocol';
import { BoardScreen } from '../src/board/BoardScreen';
import { board, card as cardView } from './board-fixtures';
import { descendants, mountTree, textOf, type Host } from './fake-tree';

// The UI tests have no DOM, so React's hooks are replaced by ./fake-tree and the screen's host elements are read and driven directly.
// Contract the screen keeps for them: a column is an element with data-column-id, a card one with data-card-id (it keeps it while picked up),
// and the column menu is a button with aria-haspopup that opens an element with role="menu" holding role="menuitem" elements.
// A card has the same kind of menu button inside it. A menu item's or dialog button's label is its text, not counting a <kbd> shortcut hint.
// A card's menu holds a colour row: a role="group" of role="menuitemradio" swatches named by aria-label ("Teal", "No colour"); a coloured card carries data-tag.
// The delete confirm is an element with role="dialog" (rendered in place, no portal) that reacts to Escape through its own onKeyDown,
// so the tests press keys on its focused button; its Cancel button is autofocused (or has focus() called on its element).
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const noop = () => undefined;

// Document listeners (a menu's Escape, outside press and scroll) are kept so a test can send the event; `activeElement` is whatever a test sets.
type Listener = (event: unknown) => void;
const listeners = new Map<string, Set<Listener>>();
const dispatch = (type: string, event: Record<string, unknown>) => [...(listeners.get(type) ?? [])].forEach((listener) => listener(event));
const fakeDocument = {
  activeElement: null as unknown,
  addEventListener: (type: string, listener: Listener) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(listener),
  removeEventListener: (type: string, listener: Listener) => void listeners.get(type)?.delete(listener),
};
class FakeNode {}
/** The element a ref holds: the test's stand-in DOM node, whose focus() is a spy. */
const domOf = (host: Host) => (host.props.ref as { current: { focus: ReturnType<typeof vi.fn> } }).current;

beforeEach(() => {
  listeners.clear();
  fakeDocument.activeElement = null;
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('window', {
    addEventListener: noop, removeEventListener: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, innerWidth: 1280, innerHeight: 800,
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args), clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => globalThis.clearTimeout(id),
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('document', fakeDocument);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The fixture board with these cards in its empty Review column. */
function boardWith(...cards: CardView[]): BoardView {
  const view = board();
  view.columns = view.columns.map((column) => (column.id === 'col-review' ? { ...column, cardIds: cards.map((entry) => entry.id) } : column));
  for (const entry of cards) view.cards[entry.id] = entry;
  return view;
}

function mountBoard(options: { view?: BoardView; models?: ModelInfo[]; accounts?: EngineAccountsView[] } = {}) {
  const send = vi.fn<(message: BoardClientMessage) => void>();
  const onOpen = vi.fn<(cardId: string) => void>();
  const onNewSession = vi.fn<(columnId: string) => void>();
  const onRestart = vi.fn<(cardId: string, size?: { cols: number; rows: number }) => void>();
  const screen = mountTree(
    <BoardScreen board={options.view ?? board()} models={options.models ?? []} send={send} onOpen={onOpen} onNewSession={onNewSession} onRestart={onRestart} accounts={options.accounts} />,
  );
  const column = (id: string): Host => screen.find((host) => host.props['data-column-id'] === id)!;
  const card = (id: string): Host => screen.find((host) => host.props['data-card-id'] === id)!;
  return { screen, send, onOpen, onNewSession, onRestart, column, card };
}

const labelOf = (host: Host) => host.children.filter((child) => typeof child === 'string' || child.tag !== 'kbd').map(textOf).join('').trim();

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

describe('BoardScreen cards', () => {
  /** A fresh board with the menu of one card open. */
  function openCardMenu(cardId: string, view?: BoardView, accounts?: EngineAccountsView[]) {
    const mounted = mountBoard({ view, accounts });
    const trigger = descendants(mounted.card(cardId)).find(isMenuTrigger);
    expect(trigger, `card ${cardId} has a menu button`).toBeDefined();
    mounted.screen.fire(trigger!, 'onClick');
    const items = () => mounted.screen.all((host) => host.props.role === 'menuitem');
    return { ...mounted, items, labels: () => items().map(labelOf) };
  }

  it('offers Switch account… in the menu of an agent card whose engine has accounts', () => {
    const accounts: EngineAccountsView[] = [{ engine: 'claude', activeId: null, accounts: [{ id: 'a1', email: 'ann@x.test', createdAt: 1 }] }];
    const view = boardWith(cardView('k1', 'idle', { engine: 'claude' }), cardView('k2', 'working', { engine: 'codex' }), cardView('k3', 'idle', { engine: 'shell' }));
    const offered = (id: string, known?: EngineAccountsView[]) => openCardMenu(id, view, known).labels().includes('Switch account…');

    expect([offered('k1', accounts), offered('k1'), offered('k2', accounts), offered('k3', accounts)]).toEqual([true, false, false, false]);
  });

  it('renames a card from its menu', () => {
    const { screen, send, onOpen, card, items } = openCardMenu('t2');
    const input = () => descendants(card('t2')).find((host) => host.tag === 'input');
    const dialogs = () => screen.all((host) => host.props.role === 'dialog');

    screen.fire(items().find((item) => labelOf(item) === 'Rename')!, 'onClick');
    expect(input()?.props.value ?? input()?.props.defaultValue).toBe('Session t2');
    screen.type(input()!, 'Fix login');
    // Backspace while editing belongs to the field, not to the card's own Delete shortcut.
    screen.fire(input()!, 'onKeyDown', { key: 'Backspace' });
    expect(dialogs()).toHaveLength(0);
    screen.fire(input()!, 'onKeyDown', { key: 'Enter' });
    expect([send.mock.calls, input()]).toEqual([[[{ type: 'board.card.rename', cardId: 't2', title: 'Fix login' }]], undefined]);

    screen.fire(card('t2'), 'onKeyDown', { key: 'F2' });
    expect(input()).toBeDefined();
    screen.type(input()!, 'Nope');
    screen.fire(input()!, 'onKeyDown', { key: 'Escape' });
    expect([send.mock.calls.length, input(), textOf(card('t2')).includes('Nope'), onOpen.mock.calls.length]).toEqual([1, undefined, false, 0]);

    // Enter on a title nobody changed is not a rename.
    screen.fire(card('t2'), 'onKeyDown', { key: 'F2' });
    screen.fire(input()!, 'onKeyDown', { key: 'Enter' });
    expect([send.mock.calls.length, input()]).toEqual([1, undefined]);
  });

  it('stops a live card from its menu, and offers no Stop on a stopped or failed one', () => {
    const view = boardWith(cardView('f1', 'failed', { engine: 'codex', failure: 'Error: not signed in' }));
    const labels = [openCardMenu('p1', view).labels(), openCardMenu('d1', view).labels(), openCardMenu('f1', view).labels()];
    expect(labels).toEqual([['Rename', 'Restart', 'Stop', 'Delete'], ['Rename', 'Delete'], ['Rename', 'Delete']]);

    const { screen, send, items } = openCardMenu('p1', view);
    screen.fire(items().find((item) => labelOf(item) === 'Stop')!, 'onClick');
    expect([send.mock.calls, screen.all((host) => host.props.role === 'menu')]).toEqual([[[{ type: 'board.session.stop', cardId: 'p1' }]], []]);
  });

  it("Restart in a card's menu calls onRestart with the card id; only running cards offer it", () => {
    const view = boardWith(cardView('f1', 'failed', { engine: 'codex', failure: 'Error: not signed in' }), cardView('s1', 'idle', { engine: 'shell' }));
    const offered = ['p1', 't1', 't2', 't3', 's1', 'd1', 'f1'].map((id) => [id, openCardMenu(id, view).labels().includes('Restart')]);
    expect(offered).toEqual([['p1', true], ['t1', true], ['t2', true], ['t3', true], ['s1', true], ['d1', false], ['f1', false]]);

    const { screen, send, onOpen, onRestart, items } = openCardMenu('p1', view);
    screen.fire(items().find((item) => labelOf(item) === 'Restart')!, 'onClick');
    // The screen does not talk to the core for this: the board that owns the terminal's size does.
    expect([onRestart.mock.calls.map(([id]) => id), send.mock.calls, onOpen.mock.calls.length, screen.all((host) => host.props.role === 'menu')]).toEqual([['p1'], [], 0, []]);
  });

  it('the first-letter jump moves on to the next item with that letter and wraps (r: Rename, Restart, Rename; s: Switch account, Stop)', () => {
    const accounts: EngineAccountsView[] = [{ engine: 'claude', activeId: null, accounts: [{ id: 'a1', email: 'ann@x.test', createdAt: 1 }] }];
    const { screen } = openCardMenu('p1', boardWith(cardView('k1', 'working', { engine: 'claude' })), accounts);
    const menu = screen.find((host) => host.props.role === 'menu')!;
    const items = screen.all((host) => host.props.role === 'menuitem').map((host) => ({ dataset: { label: String(host.props['data-label']) }, focus: vi.fn() }));
    // The menu finds its items through its own element, and the one with the focus through the document.
    (menu.props.ref as { current: unknown }).current = { querySelectorAll: () => items };
    const labels = items.map((item) => item.dataset.label);
    expect(labels).toEqual(['Rename', 'Switch account', 'Restart', 'Stop', 'Delete']);
    const jump = (from: string, key: string): string | undefined => {
      fakeDocument.activeElement = items[labels.indexOf(from)];
      for (const item of items) item.focus.mockClear();
      screen.fire(menu, 'onKeyDown', { key });
      return labels[items.findIndex((item) => item.focus.mock.calls.length > 0)];
    };

    expect([jump('Rename', 'r'), jump('Restart', 'r'), jump('Switch account', 's'), jump('Rename', 's'), jump('Stop', 's'), jump('Rename', 'd')]).toEqual([
      'Restart', 'Rename', 'Stop', 'Switch account', 'Switch account', 'Delete',
    ]);
  });

  it('deletes a card after a confirm', () => {
    const { screen, send, onOpen, card } = mountBoard();
    const dialog = () => screen.find((host) => host.props.role === 'dialog');
    const buttons = () => descendants(dialog()!).filter((host) => host.tag === 'button');
    const button = (label: string) => buttons().find((host) => labelOf(host) === label)!;
    const startsFocused = (host: Host) => {
      const element = (host.props.ref as { current?: { focus?: { mock?: { calls: unknown[] } } } } | undefined)?.current;
      return host.props.autoFocus === true || (element?.focus?.mock?.calls.length ?? 0) > 0;
    };

    // Backspace asks, Escape withdraws the question; Backspace with a modifier is not the card's key.
    screen.fire(card('t3'), 'onKeyDown', { key: 'Backspace', metaKey: true });
    expect(dialog()).toBeUndefined();
    screen.fire(card('t3'), 'onKeyDown', { key: 'Backspace' });
    expect(dialog()).toBeDefined();
    screen.fire(button('Cancel'), 'onKeyDown', { key: 'Escape' });
    expect([dialog(), send.mock.calls.length]).toEqual([undefined, 0]);

    screen.fire(card('t3'), 'onKeyDown', { key: 'Delete' });
    expect([String(dialog()!.props['aria-modal']), textOf(dialog()!).includes('Delete "Session t3"?'), textOf(dialog()!).includes('Its session stops.')]).toEqual(['true', true, true]);
    expect([buttons().map(labelOf), startsFocused(button('Cancel')), startsFocused(button('Delete'))]).toEqual([['Cancel', 'Delete'], true, false]);

    // A stray Enter or Tab lands on Cancel and destroys nothing; Tab then Enter on Delete confirms, once.
    for (const key of ['Enter', 'Tab']) screen.fire(button('Cancel'), 'onKeyDown', { key });
    expect(send.mock.calls.length).toBe(0);
    screen.fire(button('Delete'), 'onClick');
    expect([send.mock.calls, dialog(), onOpen.mock.calls.length]).toEqual([[[{ type: 'board.card.delete', cardId: 't3' }]], undefined, 0]);
  });

  it('keeps the focus inside the confirm after a click on its body', () => {
    const { screen, send, card } = mountBoard();
    const dialog = () => screen.find((host) => host.props.role === 'dialog');

    screen.fire(card('t3'), 'onKeyDown', { key: 'Delete' });
    // A click on the text lands on the dialog itself, so it must be able to hold the focus; Escape there still cancels.
    expect(dialog()!.props.tabIndex).toBe(-1);
    screen.fire(dialog()!, 'onKeyDown', { key: 'Escape' });
    expect([dialog(), send.mock.calls.length]).toEqual([undefined, 0]);
  });

  it('names the model from the catalog', () => {
    const haiku: ModelInfo = { value: 'claude-haiku-5-5', name: 'Haiku 5.5', engine: 'claude', efforts: [] };
    const { card } = mountBoard({ view: boardWith(cardView('h1', 'idle', { model: 'claude-haiku-5-5' })), models: [haiku] });
    const text = textOf(card('h1'));
    expect([text.includes('Claude'), text.includes('Haiku 5.5'), text.includes('claude-haiku-5-5')]).toEqual([true, true, false]);
  });

  it('closes the menu on Escape', () => {
    const { screen } = openCardMenu('t2');
    const menus = () => screen.all((host) => host.props.role === 'menu').length;

    expect(menus()).toBe(1);
    dispatch('keydown', { key: 'Escape', isComposing: false, stopPropagation: noop });
    expect(menus()).toBe(0);
  });

  it('keeps a menu open while something else scrolls, and closes a pointer menu when its own container does', () => {
    const { screen, card } = mountBoard();
    const menus = () => screen.all((host) => host.props.role === 'menu').length;
    // A terminal printing scrolls its own viewport; the board scrolling carries the cards along.
    const scroll = (carriesAnchor: boolean) => dispatch('scroll', { target: Object.assign(new FakeNode(), { contains: () => carriesAnchor }) });

    // The menu listens once it is on screen, which in this harness is the first read of the tree after the click.
    screen.fire(card('t2'), 'onContextMenu', { clientX: 40, clientY: 30 });
    expect(menus()).toBe(1);
    scroll(false);
    expect(menus()).toBe(1);
    scroll(true);
    expect(menus()).toBe(0);

    // Hanging under its … button, the menu travels with the container instead of closing.
    screen.fire(descendants(card('t2')).find(isMenuTrigger)!, 'onClick');
    expect(menus()).toBe(1);
    scroll(false);
    scroll(true);
    expect(menus()).toBe(1);
  });

  it('gives the focus back to what had it when the confirm closes, and not when it only unmounts', () => {
    const trigger = { isConnected: true, focus: vi.fn() };
    const ask = () => {
      const mounted = mountBoard();
      fakeDocument.activeElement = trigger;
      mounted.screen.fire(mounted.card('t3'), 'onKeyDown', { key: 'Delete' });
      const button = (label: string) => mounted.screen.find((host) => host.tag === 'button' && labelOf(host) === label)!;
      // The dialog is on screen, and so has taken its trigger, at the first read of the tree.
      expect(button('Cancel')).toBeDefined();
      return { ...mounted, button };
    };

    ask().screen.unmount();
    expect(trigger.focus).not.toHaveBeenCalled();
    const cancelled = ask();
    cancelled.screen.fire(cancelled.button('Cancel'), 'onClick');
    expect(trigger.focus).toHaveBeenCalledTimes(1);
    const confirmed = ask();
    confirmed.screen.fire(confirmed.button('Delete'), 'onClick');
    expect([trigger.focus.mock.calls.length, confirmed.send.mock.calls.length]).toEqual([2, 1]);
  });

  it('keeps Tab inside the confirm', () => {
    const { screen, card } = mountBoard();
    screen.fire(card('t3'), 'onKeyDown', { key: 'Delete' });
    const button = (label: string) => screen.find((host) => host.tag === 'button' && labelOf(host) === label)!;
    const press = (from: string, shiftKey: boolean) => {
      fakeDocument.activeElement = domOf(button(from));
      return screen.fire(button(from), 'onKeyDown', { key: 'Tab', shiftKey }).prevented;
    };

    // Tab from the last button wraps to the first, Shift+Tab from the first to the last; elsewhere the browser's own step is left alone.
    expect([press('Delete', false), domOf(button('Cancel')).focus.mock.calls.length]).toEqual([true, 1]);
    expect([press('Cancel', true), domOf(button('Delete')).focus.mock.calls.length]).toEqual([true, 1]);
    expect([press('Cancel', false), press('Delete', true)]).toEqual([false, false]);
  });

  it('shows a failed card in red with its line', () => {
    const line = 'Error: not signed in, run codex login';
    const { card } = mountBoard({ view: boardWith(cardView('f1', 'failed', { engine: 'codex', failure: line }), cardView('i1', 'idle')) });
    const chip = descendants(card('f1')).find((host) => textOf(host).trim() === 'Failed');
    const classes = [chip, ...(chip ? descendants(chip) : [])].flatMap((host) => String(host?.props.className ?? '').split(' '));
    const text = textOf(card('f1'));

    expect([chip !== undefined, classes.includes('failed')]).toEqual([true, true]);
    expect([text.includes(line), text.indexOf('Failed') < text.indexOf(line), textOf(card('i1')).includes('Error')]).toEqual([true, true, false]);
  });

  it('a coloured card carries data-tag and an uncoloured one carries none', () => {
    const view = boardWith(cardView('c1', 'idle', { color: 'violet' }), cardView('c2', 'needs-you', { color: 'red' }), cardView('c3', 'idle', { color: null }));
    const { card } = mountBoard({ view });

    expect(['c1', 'c2', 'c3', 't1'].map((id) => card(id).props['data-tag'] ?? null)).toEqual(['violet', 'red', null, null]);
  });

  it('the card menu offers a colour row; picking sends board.card.color and closes the menu', () => {
    const view = boardWith(cardView('c1', 'working', { color: 'blue' }));
    const open = () => {
      const opened = openCardMenu('c1', view);
      const menu = () => opened.screen.find((host) => host.props.role === 'menu');
      const radios = () => opened.screen.all((host) => host.props.role === 'menuitemradio');
      const radio = (name: string) => radios().find((host) => host.props['aria-label'] === name)!;
      return { ...opened, menu, radios, radio };
    };

    const teal = open();
    const rows = descendants(teal.menu()!).flatMap((host) => (host.props.role === 'group' ? [String(host.props['aria-label'])] : host.props.role === 'menuitem' ? [labelOf(host)] : []));
    expect(rows).toEqual(['Rename', 'Restart', 'Stop', 'Session colour', 'Delete']);
    expect(teal.radios().filter((host) => String(host.props['aria-checked']) === 'true').map((host) => host.props['aria-label'])).toEqual(['Blue']);
    teal.screen.fire(teal.radio('Teal'), 'onClick');
    expect([teal.send.mock.calls, teal.menu()]).toEqual([[[{ type: 'board.card.color', cardId: 'c1', color: 'teal' }]], undefined]);

    const none = open();
    none.screen.fire(none.radio('No colour'), 'onClick');
    expect([none.send.mock.calls, none.menu()]).toEqual([[[{ type: 'board.card.color', cardId: 'c1', color: null }]], undefined]);
  });
});

describe('BoardScreen QA findings', () => {
  it('a filtered empty board shows one line and show all', () => {
    const idle: BoardView = {
      columns: [{ id: 'c-todo', name: 'To do', cardIds: ['a', 'b'] }, { id: 'c-done', name: 'Done', cardIds: [] }],
      cards: { a: cardView('a', 'idle'), b: cardView('b', 'stopped') },
    };
    const { screen } = mountBoard({ view: idle });
    const filter = (label: string) => screen.find((host) => host.tag === 'button' && textOf(host).startsWith(label))!;
    const columns = () => screen.all((host) => host.props['data-column-id'] !== undefined).length;
    const showAll = () => screen.find((host) => host.tag === 'button' && textOf(host).trim() === 'Show all');
    const times = (line: string) => textOf(screen.tree).split(line).length - 1;
    const alone = (line: string) => screen.all((host) => textOf(host).trim() === line).length > 0;

    for (const [label, line] of [['Needs you', 'No sessions need you'], ['Working', 'No sessions are working'], ['Unread', 'Nothing unread']] as const) {
      screen.fire(filter(label), 'onClick');
      expect([label, times(line), alone(line), columns(), showAll() !== undefined]).toEqual([label, 1, true, 0, true]);
    }
    screen.fire(showAll()!, 'onClick');
    expect([columns(), showAll()]).toEqual([2, undefined]);
  });

  it('deleting a column with cards can be undone', () => {
    vi.useFakeTimers();
    // Done holds d1 and d2; its cards go to Review, the column on its left.
    const deleteDone = () => {
      const mounted = openMenu('col-done');
      mounted.screen.fire(mounted.item('Delete'), 'onClick');
      const deletes = () => mounted.send.mock.calls.map(([message]) => message).filter((message) => message.type === 'board.column.delete');
      const cardsIn = (id: string) => (mounted.column(id) ? descendants(mounted.column(id)).filter((host) => host.props['data-card-id'] !== undefined).map((host) => host.props['data-card-id']) : null);
      const undo = () => mounted.screen.find((host) => host.tag === 'button' && textOf(host).trim() === 'Undo');
      return { ...mounted, deletes, cardsIn, undo };
    };
    const sent = [{ type: 'board.column.delete', columnId: 'col-done' }];

    // At once: the cards sit in Review, the toast says so, and the core has heard nothing.
    const undone = deleteDone();
    expect([undone.cardsIn('col-done'), undone.cardsIn('col-review'), textOf(undone.screen.tree).includes('2 sessions moved to Review'), undone.undo() !== undefined, undone.deletes()]).toEqual([null, ['d1', 'd2'], true, true, []]);
    vi.advanceTimersByTime(5_999);
    expect(undone.deletes()).toEqual([]);
    undone.screen.fire(undone.undo()!, 'onClick');
    vi.advanceTimersByTime(60_000);
    expect([undone.cardsIn('col-done'), undone.cardsIn('col-review'), undone.undo(), undone.deletes()]).toEqual([['d1', 'd2'], [], undefined, []]);

    const expired = deleteDone();
    vi.advanceTimersByTime(5_999);
    expect(expired.deletes()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(expired.deletes()).toEqual(sent);
    vi.advanceTimersByTime(60_000);
    expect(expired.deletes()).toEqual(sent);

    // The owner leaves the board with the toast still up: the delete is not lost.
    const left = deleteDone();
    left.screen.unmount();
    expect(left.deletes()).toEqual(sent);
    vi.advanceTimersByTime(60_000);
    expect(left.deletes()).toEqual(sent);
  });

  it('add column keeps an empty name with a hint', () => {
    const { screen, send } = mountBoard();
    const input = () => screen.find((host) => host.tag === 'input');
    const hinted = () => textOf(screen.tree).includes('Name the column');

    screen.fire(screen.find((host) => host.tag === 'button' && textOf(host).trim() === 'Add column')!, 'onClick');
    expect([input()?.props.placeholder, hinted()]).toEqual(['Column name', false]);
    screen.fire(input()!, 'onKeyDown', { key: 'Enter' });
    expect([input() !== undefined, hinted(), send.mock.calls.length]).toEqual([true, true, 0]);

    screen.type(input()!, 'Blocked');
    screen.fire(input()!, 'onKeyDown', { key: 'Enter' });
    expect([send.mock.calls, input()]).toEqual([[[{ type: 'board.column.add', name: 'Blocked' }]], undefined]);
  });

  it('sends a column delete still waiting when the page hides or the app quits, and not one that was undone', () => {
    vi.useFakeTimers();
    const handlers = new Map<string, () => void>();
    let quit: (() => void) | undefined;
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: () => void) => void handlers.set(type, listener), removeEventListener: (type: string) => void handlers.delete(type),
      requestAnimationFrame: () => 0, cancelAnimationFrame: noop, innerWidth: 1280, innerHeight: 800,
      setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args), clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => globalThis.clearTimeout(id),
      matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
      coderayDesktop: { onQuitRequest: (listener: () => void) => { quit = listener; return noop; } },
    });
    const deleteDone = () => {
      const mounted = openMenu('col-done');
      mounted.screen.fire(mounted.item('Delete'), 'onClick');
      const deletes = () => mounted.send.mock.calls.map(([message]) => message).filter((message) => message.type === 'board.column.delete');
      return { ...mounted, deletes };
    };
    const sent = [{ type: 'board.column.delete', columnId: 'col-done' }];

    const hidden = deleteDone();
    expect(hidden.deletes()).toEqual([]);
    handlers.get('pagehide')!();
    vi.advanceTimersByTime(60_000);
    expect(hidden.deletes()).toEqual(sent);

    const quitting = deleteDone();
    quit!();
    expect(quitting.deletes()).toEqual(sent);

    const undone = deleteDone();
    undone.screen.fire(undone.screen.find((host) => host.tag === 'button' && textOf(host).trim() === 'Undo')!, 'onClick');
    handlers.get('pagehide')!();
    quit!();
    expect(undone.deletes()).toEqual([]);
  });

  it('Cmd+Z or Ctrl+Z undoes a column delete while its toast shows', () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: Listener) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(listener),
      removeEventListener: (type: string, listener: Listener) => void listeners.get(type)?.delete(listener),
      requestAnimationFrame: () => 0, cancelAnimationFrame: noop, innerWidth: 1280, innerHeight: 800,
      setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args), clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => globalThis.clearTimeout(id),
      matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    });
    const deleteDone = () => {
      const mounted = openMenu('col-done');
      mounted.screen.fire(mounted.item('Delete'), 'onClick');
      const deletes = () => mounted.send.mock.calls.map(([message]) => message).filter((message) => message.type === 'board.column.delete');
      return { ...mounted, deletes };
    };
    const press = (init: Record<string, unknown>) => dispatch('keydown', {
      key: 'z', code: 'KeyZ', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, defaultPrevented: false, target: { closest: () => null, tagName: 'DIV' },
      preventDefault: noop, stopPropagation: noop, ...init,
    });

    for (const init of [{ metaKey: true }, { ctrlKey: true }]) {
      const undone = deleteDone();
      press(init);
      vi.advanceTimersByTime(60_000);
      expect([JSON.stringify(init), undone.deletes(), undone.column('col-done') !== undefined]).toEqual([JSON.stringify(init), [], true]);
    }

    // A plain z and a redo are not an undo.
    const kept = deleteDone();
    press({});
    press({ metaKey: true, shiftKey: true });
    vi.advanceTimersByTime(6_000);
    expect(kept.deletes()).toEqual([{ type: 'board.column.delete', columnId: 'col-done' }]);
  });

  it('Cmd+Z undoes a column delete by its physical key, on a Russian layout too', () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: Listener) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(listener),
      removeEventListener: (type: string, listener: Listener) => void listeners.get(type)?.delete(listener),
      requestAnimationFrame: () => 0, cancelAnimationFrame: noop, innerWidth: 1280, innerHeight: 800,
      setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args), clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => globalThis.clearTimeout(id),
      matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    });
    const mounted = openMenu('col-done');
    mounted.screen.fire(mounted.item('Delete'), 'onClick');
    dispatch('keydown', {
      key: 'я', code: 'KeyZ', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, defaultPrevented: false, target: { closest: () => null, tagName: 'DIV' },
      preventDefault: noop, stopPropagation: noop,
    });
    vi.advanceTimersByTime(60_000);
    expect([mounted.send.mock.calls.map(([message]) => message).filter((message) => message.type === 'board.column.delete'), mounted.column('col-done') !== undefined]).toEqual([[], true]);
  });
});
