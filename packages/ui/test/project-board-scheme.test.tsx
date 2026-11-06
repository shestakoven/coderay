import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardView, CardView, ClientMessage, HubProject } from '@ide/protocol';
import { ProjectBoard } from '../src/shell/ProjectBoard';
import { card } from './board-fixtures';
import { mountTree, textOf } from './fake-tree';
import { memoryStorage } from './memory-storage';

// The board's wiring of the scheme pane, with no DOM and no socket: the connection, the terminal hub and the map views are stand-ins, the
// window keeps its listeners so a test can send a key, and the screens are read and driven through their host elements. Contract the board keeps
// for that: only hooks from 'react', no portal; a card is an element with data-card-id; the session view is div.bsess, the pane aside.scheme, the
// toggle a <button> whose text is exactly "Scheme"; Esc and Cmd+\ are window keydown listeners that look at event.target.closest(...).
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const link = vi.hoisted(() => ({
  onMessage: null as null | ((message: unknown) => void),
  onStatus: null as null | ((status: string) => void),
  send: null as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock('../src/net/socket', () => ({
  connect: (_token: string, onMessage: (message: unknown) => void, onStatus: (status: string) => void) => {
    link.onMessage = onMessage;
    link.onStatus = onStatus;
    return { send: link.send, close: vi.fn() };
  },
  fitsFrame: () => true,
}));
vi.mock('../src/terminal/terminal-hub', () => ({
  TerminalHub: class {
    attach = vi.fn(() => true);
    fit = vi.fn();
    focus = vi.fn();
    dispose = vi.fn();
    restore = vi.fn();
    opened = vi.fn();
    output = vi.fn();
    exited = vi.fn();
    closed = vi.fn();
  },
}));
vi.mock('@xyflow/react', () => ({ ReactFlowProvider: ({ children }: { children?: unknown }) => children }));
vi.mock('../src/overview/OverviewView', () => ({ OverviewView: () => null, OverviewPending: () => null }));
vi.mock('../src/c4/C4View', () => ({ C4View: () => null }));

const noop = () => undefined;
class FakeNode {}

type Listener = (event: unknown) => void;
const listeners = new Map<string, Set<Listener>>();

beforeEach(() => {
  vi.useFakeTimers();
  listeners.clear();
  link.send = vi.fn((_message: ClientMessage) => true);
  const store = memoryStorage();
  vi.stubGlobal('window', {
    addEventListener: (type: string, listener: Listener) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(listener),
    removeEventListener: (type: string, listener: Listener) => void listeners.get(type)?.delete(listener),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (handle: number) => clearTimeout(handle),
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: store,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('localStorage', store);
  vi.stubGlobal('document', { activeElement: null, addEventListener: noop, removeEventListener: noop });
  vi.stubGlobal('navigator', { platform: 'MacIntel' });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('ResizeObserver', class { observe = noop; unobserve = noop; disconnect = noop; });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const project: HubProject = { id: 'proj', root: '/work/demo', name: 'demo', state: 'running', port: 4317, token: 'x', error: null };

const boardOf = (...cards: CardView[]): BoardView => ({
  columns: [{ id: 'col-todo', name: 'To do', cardIds: cards.map((entry) => entry.id) }],
  cards: Object.fromEntries(cards.map((entry) => [entry.id, entry])),
});

function mountBoard(...cards: CardView[]) {
  const screen = mountTree(
    <ProjectBoard project={project} token="x" active settingsRequest={0} onBadge={noop} onBusy={noop} onStatus={noop} onReview={noop} onLimits={noop} />,
  );
  link.onStatus!('open');
  link.onMessage!({ type: 'board.snapshot', board: boardOf(...cards) });
  const open = (id: string) => {
    screen.fire(screen.find((host) => host.props['data-card-id'] === id)!, 'onClick');
    // The session view mounts with this render, before any key is pressed.
    void screen.tree;
  };
  const session = () => screen.find((host) => String(host.props.className ?? '').split(' ').includes('bsess'));
  const pane = () => screen.find((host) => host.tag === 'aside' && String(host.props.className ?? '').split(' ').includes('scheme'));
  const text = () => textOf(screen.tree);
  /** Sends a key to the window's listeners, as the browser does when nothing below stopped it. */
  const press = (init: Record<string, unknown>, inside: string | null = null) => {
    const event = {
      key: '', code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, defaultPrevented: false, isComposing: false,
      target: { closest: (selector: string) => (inside !== null && selector.split(',').map((part) => part.trim()).includes(inside) ? {} : null) },
      preventDefault: vi.fn(() => {
        event.defaultPrevented = true;
      }),
      ...init,
    };
    for (const listener of [...(listeners.get('keydown') ?? [])]) listener(event);
    void screen.tree;
    return event;
  };
  const sent = () => link.send.mock.calls.map(([message]) => message as ClientMessage);
  return { screen, open, session, pane, text, press, sent };
}

const cmdBackslash = { key: '\\', code: 'Backslash', metaKey: true };

describe('ProjectBoard and the scheme pane', () => {
  it('routes an answer from the core to the pane by its request id', () => {
    const board = mountBoard(card('p1', 'working'));
    board.open('p1');
    board.press(cmdBackslash);
    const ask = board.sent().find((message) => message.type === 'board.review.refresh');
    expect(ask).toEqual({ type: 'board.review.refresh', requestId: expect.any(String), cardId: 'p1' });
    const requestId = (ask as { requestId: string }).requestId;

    link.onMessage!({ type: 'board.control.result', requestId: 'someone-else', error: 'Not this one.' });
    expect([board.text().includes('Not this one.'), board.text().includes('Reading the real diff')]).toEqual([false, true]);
    link.onMessage!({ type: 'board.control.result', requestId, error: 'The review could not be computed.' });
    expect([board.text().includes('The review could not be computed.'), board.text().includes('Reading the real diff')]).toEqual([true, false]);
  });

  it('opens and closes the open session\'s pane with Cmd+\\ and only there', () => {
    const board = mountBoard(card('p1', 'working'), card('s1', 'idle', { engine: 'shell' }));

    // On the board there is no session to show a scheme for.
    expect(board.press(cmdBackslash).defaultPrevented).toBe(false);

    board.open('p1');
    expect(board.pane()).toBeUndefined();
    expect(board.press({ key: '\\', code: 'Backslash' }).defaultPrevented).toBe(false);
    expect(board.press({ key: '\\', code: 'Backslash', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(board.pane()).toBeUndefined();

    expect([board.press(cmdBackslash).defaultPrevented, board.pane() !== undefined]).toEqual([true, true]);
    expect([board.press(cmdBackslash).defaultPrevented, board.pane() !== undefined]).toEqual([true, false]);

    // Any layout: the key is found by its code too.
    expect([board.press({ key: '«', code: 'Backslash', metaKey: true }).defaultPrevented, board.pane() !== undefined]).toEqual([true, true]);
  });

  it('does not open a scheme for a terminal card', () => {
    const board = mountBoard(card('s1', 'idle', { engine: 'shell' }));
    board.open('s1');
    expect([board.session() !== undefined, board.press(cmdBackslash).defaultPrevented, board.pane()]).toEqual([true, false, undefined]);
  });

  it('keeps Esc inside the pane from leaving the session', () => {
    const board = mountBoard(card('p1', 'working'));
    board.open('p1');
    board.press(cmdBackslash);
    expect(board.pane()).toBeDefined();

    expect([board.press({ key: 'Escape' }, '.scheme').defaultPrevented, board.session() !== undefined]).toEqual([false, true]);
    // The key does leave from the rest of the session view.
    expect([board.press({ key: 'Escape' }).defaultPrevented, board.session()]).toEqual([true, undefined]);
  });
});
