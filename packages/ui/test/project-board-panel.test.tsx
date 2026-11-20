import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardView, CardView, ClientMessage, HubProject } from '@ide/protocol';
import { card } from './board-fixtures';
import type { Host } from './fake-tree';
import { memoryStorage } from './memory-storage';

// The board's wiring of the sessions panel, with no DOM and no socket: the same stand-ins as project-board-scheme.test.tsx. Contract the board keeps for
// that: the panel is aside.spanel (+ is-collapsed when hidden), its Board item a role="tab" element with the text "Board", a session row a
// button.spanel-row with data-card-id, the grip beside it a role="separator" (the Splitter) that keeps its size in aria-valuenow, and the project's root
// element div.pboard carries the panel's width in style['--spanel-w']. Cmd+B is a window keydown listener that looks at event.target.closest(...).
// The panel's state is one store per window, so every test loads the board's modules again, and mounts with the fake tree that goes with them.
const fake = vi.hoisted(() => ({ mountTree: null as null | (typeof import('./fake-tree'))['mountTree'] }));

vi.mock('react', async (importOriginal) => {
  const tree = await import('./fake-tree');
  fake.mountTree = tree.mountTree;
  return { ...(await importOriginal<typeof import('react')>()), ...tree.hooks };
});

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

const project: HubProject = { id: 'proj', root: '/work/demo', name: 'demo', state: 'running', port: 4317, token: 'x', error: null, color: null };

const boardOf = (...cards: CardView[]): BoardView => ({
  columns: [{ id: 'col-todo', name: 'To do', cardIds: cards.map((entry) => entry.id) }],
  cards: Object.fromEntries(cards.map((entry) => [entry.id, entry])),
});

const hasClass = (host: Host, name: string): boolean => String(host.props.className ?? '').split(' ').includes(name);

/** A window that has just loaded the board: its projects share the panel's state. */
async function loadWindow() {
  vi.resetModules();
  const { ProjectBoard } = await import('../src/shell/ProjectBoard');
  return (active: boolean, ...cards: CardView[]) => mountProject(ProjectBoard, active, ...cards);
}

function mountProject(ProjectBoard: typeof import('../src/shell/ProjectBoard').ProjectBoard, active: boolean, ...cards: CardView[]) {
  const screen = fake.mountTree!(
    <ProjectBoard project={project} token="x" active={active} settingsRequest={0} onBadge={noop} onBusy={noop} onStatus={noop} onReview={noop} onLimits={noop} />,
  );
  link.onStatus!('open');
  link.onMessage!({ type: 'board.snapshot', board: boardOf(...cards) });
  const panel = () => screen.find((host) => host.tag === 'aside' && hasClass(host, 'spanel'))!;
  const row = (id: string) => screen.find((host) => host.tag === 'button' && hasClass(host, 'spanel-row') && host.props['data-card-id'] === id)!;
  const boardItem = () => screen.find((host) => host.props.role === 'tab' && host.children.some((child) => typeof child === 'string' && child.includes('Board')))!;
  const session = () => screen.find((host) => hasClass(host, 'bsess'));
  const grip = () => screen.find((host) => host.props.role === 'separator');
  return { screen, panel, row, boardItem, session, grip };
}

/** Sends a key to the window's listeners, as the browser does when nothing below stopped it. */
function press(init: Record<string, unknown>, inside: string | null = null) {
  const event = {
    key: '', code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, defaultPrevented: false,
    target: { closest: (selector: string) => (inside !== null && selector.split(',').map((part) => part.trim()).includes(inside) ? {} : null) },
    preventDefault: vi.fn(() => {
      event.defaultPrevented = true;
    }),
    ...init,
  };
  for (const listener of [...(listeners.get('keydown') ?? [])]) listener(event);
  return event;
}

const KEY_B = { key: 'b', code: 'KeyB' };
const kept = (key: string) => localStorage.getItem(`coderay.sessions.${key}`);

describe('ProjectBoard and the sessions panel', () => {
  it('Cmd+B hides and shows the panel, from the terminal too, once for the window however many projects are open, and not with other modifiers or in a menu or dialog', async () => {
    const mountBoard = await loadWindow();
    const shown = mountBoard(true, card('p1', 'working'));
    const other = mountBoard(false, card('p1', 'working'));
    const hidden = () => [hasClass(shown.panel(), 'is-collapsed'), hasClass(other.panel(), 'is-collapsed')];
    expect([hidden(), kept('collapsed')]).toEqual([[false, false], null]);

    const ignored = [
      press({ ...KEY_B }), press({ ...KEY_B, ctrlKey: true }), press({ ...KEY_B, metaKey: true, ctrlKey: true }), press({ ...KEY_B, metaKey: true, shiftKey: true }),
      press({ ...KEY_B, metaKey: true, altKey: true }), press({ ...KEY_B, metaKey: true, repeat: true }),
      press({ ...KEY_B, metaKey: true }, '[role="menu"]'), press({ ...KEY_B, metaKey: true }, '[role="dialog"]'),
    ];
    expect([ignored.map((event) => event.defaultPrevented), hidden(), kept('collapsed')]).toEqual([[false, false, false, false, false, false, false, false], [false, false], null]);

    // A key something else has already taken is not ours.
    const taken = press({ ...KEY_B, metaKey: true, defaultPrevented: true });
    expect([taken.preventDefault.mock.calls.length, hidden(), kept('collapsed')]).toEqual([0, [false, false], null]);

    // One press is one toggle, though both projects listen: the first to take the key claims it.
    expect([press({ ...KEY_B, metaKey: true }).defaultPrevented, hidden(), kept('collapsed')]).toEqual([true, [true, true], '1']);
    expect([press({ ...KEY_B, metaKey: true }, '.xterm').defaultPrevented, hidden(), kept('collapsed')]).toEqual([true, [false, false], '0']);

    // Where Cmd is not the key, Ctrl is, except in the terminal, where Ctrl+B is the shell's own.
    vi.stubGlobal('navigator', { platform: 'Win32' });
    const refused = [press({ ...KEY_B, metaKey: true }), press({ ...KEY_B, ctrlKey: true, metaKey: true }), press({ ...KEY_B, ctrlKey: true }, '.xterm')];
    expect([refused.map((event) => event.defaultPrevented), hidden()]).toEqual([[false, false, false], [false, false]]);
    expect([press({ ...KEY_B, ctrlKey: true }).defaultPrevented, hidden()]).toEqual([true, [true, true]]);
  });

  it('the grip beside the panel resizes it by keyboard and keeps the width, and goes while the panel is hidden by its button', async () => {
    const { screen, grip } = (await loadWindow())(true, card('p1', 'working'));
    const root = () => screen.find((host) => hasClass(host, 'pboard'))!;
    const width = () => [grip()!.props['aria-valuenow'], (root().props.style as Record<string, string>)['--spanel-w'], kept('width')];
    const arrow = (key: string, shiftKey = false) => {
      screen.fire(grip()!, 'onKeyDown', { key, shiftKey });
      return width();
    };

    expect([grip()!.props['aria-label'], grip()!.props['aria-valuemin'], grip()!.props['aria-valuemax'], width()]).toEqual(['Resize sessions panel', 200, 360, [264, '264px', null]]);
    expect([arrow('ArrowRight'), arrow('ArrowRight', true), arrow('Home'), arrow('End')]).toEqual([[280, '280px', '280'], [344, '344px', '344'], [200, '200px', '200'], [360, '360px', '360']]);

    const click = (label: string) => screen.fire(screen.find((host) => host.props['aria-label'] === label)!, 'onClick');
    click('Hide sessions');
    expect(grip()).toBeUndefined();
    click('Show sessions');
    expect(width()).toEqual([360, '360px', '360']);
  });

  it('a session opens from the panel and its row is current, and the Board item closes it', async () => {
    const { screen, row, boardItem, session } = (await loadWindow())(true, card('p1', 'working'), card('p2', 'idle'));
    const current = () => [row('p1').props['aria-current'], row('p2').props['aria-current']];

    expect([session(), current()]).toEqual([undefined, [undefined, undefined]]);
    screen.fire(row('p2'), 'onClick');
    expect([session() !== undefined, current()]).toEqual([true, [undefined, 'true']]);
    screen.fire(boardItem(), 'onClick');
    expect([session(), current()]).toEqual([undefined, [undefined, undefined]]);
  });

  it('the connection pill shows once: in the panel, and in the main area while the panel is hidden', async () => {
    const { screen } = (await loadWindow())(true, card('p1', 'working'));
    link.onStatus!('closed');
    const pills = () => screen.all((host) => hasClass(host, 'pb-conn')).map((host) => {
      for (let node: Host | null = host; node; node = node.parent) if (node.tag === 'aside' && hasClass(node, 'spanel')) return 'panel';
      return 'main';
    });

    expect(pills()).toEqual(['panel']);
    press({ ...KEY_B, metaKey: true });
    expect(pills()).toEqual(['main']);
    link.onStatus!('open');
    expect(pills()).toEqual([]);
  });
});
