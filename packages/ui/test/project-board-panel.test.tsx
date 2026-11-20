import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardView, CardView, ClientMessage, HubProject } from '@ide/protocol';
import type { OpenRequest } from '../src/shell/ProjectBoard';
import { card } from './board-fixtures';
import { descendants, type Host } from './fake-tree';
import { memoryStorage } from './memory-storage';

// The board's wiring of the sessions panel, with no DOM and no socket: the same stand-ins as project-board-scheme.test.tsx. Contract the board keeps for
// that: the panel is aside.spanel (+ is-collapsed when hidden), its Board item a role="tab" element with the text "Board", a session row a
// button.spanel-row with data-card-id, the grip beside it a role="separator" (the Splitter) that keeps its size in aria-valuenow, and the project's root
// element div.pboard carries the panel's width in style['--spanel-w']. Cmd+B is a window keydown listener that looks at event.target.closest(...), and at
// event.target (or document.activeElement) for a text field: tagName INPUT or TEXTAREA, or isContentEditable.
// - A toggle (button[aria-label="Hide sessions" | "Show sessions"], its key in data-keys) has the focus when it asks for it as it mounts (autoFocus) or
//   when focus() was called on the element its ref object holds; the fake DOM fills a ref after the component's effects, so a mounting toggle cannot be
//   focused by an effect of its own first run.
// - The focus inside the panel is document.activeElement.closest('.spanel'); the board's card behind a session is found with querySelector on the
//   element of div.pb-pane (the one with a ref), and focused with focus().
// - The terminal hub is a recording stand-in: the drag's fit is hub.fit(id); a ResizeObserver callback may be called with no entries.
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

// The terminal hubs the boards make, and the callback of every ResizeObserver they set up, so a test can see what a drag asks of the terminal.
const made = vi.hoisted(() => ({ hubs: [] as { fit: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> }[], resizes: [] as (() => void)[] }));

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
    constructor() {
      made.hubs.push(this);
    }
  },
}));
vi.mock('@xyflow/react', () => ({ ReactFlowProvider: ({ children }: { children?: unknown }) => children }));
vi.mock('../src/overview/OverviewView', () => ({ OverviewView: () => null, OverviewPending: () => null }));
vi.mock('../src/c4/C4View', () => ({ C4View: () => null }));

const noop = () => undefined;
class FakeNode {}

type Listener = (event: unknown) => void;
const listeners = new Map<string, Set<Listener>>();

// Animation frames wait until a test lets them run, nested ones too.
const frames: (() => void)[] = [];
const flushFrames = () => {
  while (frames.length > 0) frames.shift()!();
};

beforeEach(() => {
  vi.useFakeTimers();
  listeners.clear();
  made.hubs.length = 0;
  made.resizes.length = 0;
  frames.length = 0;
  link.send = vi.fn((_message: ClientMessage) => true);
  const store = memoryStorage();
  vi.stubGlobal('window', {
    addEventListener: (type: string, listener: Listener) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(listener),
    removeEventListener: (type: string, listener: Listener) => void listeners.get(type)?.delete(listener),
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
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
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) {
      made.resizes.push(callback);
    }

    observe = noop;
    unobserve = noop;
    disconnect = noop;
  });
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
  const state = { openRequest: null as OpenRequest | null };
  function Harness() {
    return <ProjectBoard project={project} token="x" active={active} settingsRequest={0} openRequest={state.openRequest} onBadge={noop} onBusy={noop} onStatus={noop} onReview={noop} onLimits={noop} />;
  }
  const screen = fake.mountTree!(<Harness />);
  link.onStatus!('open');
  link.onMessage!({ type: 'board.snapshot', board: boardOf(...cards) });
  /** The palette asks this project to open a session. */
  const request = (cardId: string) => {
    state.openRequest = { projectId: project.id, cardId, seq: (state.openRequest?.seq ?? 0) + 1 };
    void screen.tree;
  };
  const panel = () => screen.find((host) => host.tag === 'aside' && hasClass(host, 'spanel'))!;
  const row = (id: string) => screen.find((host) => host.tag === 'button' && hasClass(host, 'spanel-row') && host.props['data-card-id'] === id)!;
  const boardItem = () => screen.find((host) => host.props.role === 'tab' && host.children.some((child) => typeof child === 'string' && child.includes('Board')))!;
  const session = () => screen.find((host) => hasClass(host, 'bsess'));
  const grip = () => screen.find((host) => host.props.role === 'separator');
  return { screen, panel, row, boardItem, session, grip, request };
}

/** Sends a key to the window's listeners, as the browser does when nothing below stopped it. */
function press(init: Record<string, unknown>, inside: string | null = null, target: Record<string, unknown> = {}) {
  const event = {
    key: '', code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, defaultPrevented: false,
    target: { tagName: 'DIV', isContentEditable: false, closest: (selector: string) => (inside !== null && selector.split(',').map((part) => part.trim()).includes(inside) ? {} : null), ...target },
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

/** What the page holds as the focused element, as `document.activeElement` and as the target of a key. */
const holder = (target: Record<string, unknown>) => ({ tagName: 'DIV', isContentEditable: false, closest: () => null, ...target });
const focusIs = (element: unknown) => void ((document as unknown as { activeElement: unknown }).activeElement = element);

/** An element has the focus when it asks for it as it mounts, or when focus() was called on the element its ref holds. */
const focused = (host: Host): boolean => {
  const element = (host.props.ref as { current?: { focus?: { mock?: { calls: unknown[] } } } } | undefined)?.current;
  return host.props.autoFocus === true || (element?.focus?.mock?.calls.length ?? 0) > 0;
};

/** Puts a node of the test's into the element's ref, so the focus() calls on it can be told apart. */
function focusProbe(host: Host) {
  const focus = vi.fn();
  const ref = host.props.ref as ((node: unknown) => void) | { current: unknown } | undefined;
  expect(ref, 'the element keeps its node in a ref').toBeDefined();
  const node = { focus, scrollIntoView: vi.fn(), blur: vi.fn() };
  if (typeof ref === 'function') ref(node);
  else ref!.current = node;
  return focus;
}

describe('ProjectBoard and the sessions panel', () => {
  it('Cmd+B hides and shows the panel, from the terminal too, once for the window however many projects are open, and not with other modifiers or in a menu or dialog', async () => {
    const mountBoard = await loadWindow();
    const shown = mountBoard(true, card('p1', 'working'));
    const other = mountBoard(false, card('p1', 'working'));
    const hidden = () => [hasClass(shown.panel(), 'is-collapsed'), hasClass(other.panel(), 'is-collapsed')];
    const toggle = (label: string) => shown.screen.find((host) => host.tag === 'button' && host.props['aria-label'] === label)!;
    // The tooltip names the platform's key; spaces and a plus are a matter of the bar's style.
    const keys = (label: string) => String(toggle(label).props['data-keys']).replace(/[\s+]/g, '');
    expect([hidden(), kept('collapsed'), focused(toggle('Hide sessions')), keys('Hide sessions')]).toEqual([[false, false], null, false, '⌘B']);

    const ignored = [
      press({ ...KEY_B }), press({ ...KEY_B, ctrlKey: true }), press({ ...KEY_B, metaKey: true, ctrlKey: true }), press({ ...KEY_B, metaKey: true, shiftKey: true }),
      press({ ...KEY_B, metaKey: true, altKey: true }), press({ ...KEY_B, metaKey: true, repeat: true }),
      press({ ...KEY_B, metaKey: true }, '[role="menu"]'), press({ ...KEY_B, metaKey: true }, '[role="dialog"]'),
    ];
    expect([ignored.map((event) => event.defaultPrevented), hidden(), kept('collapsed')]).toEqual([[false, false, false, false, false, false, false, false], [false, false], null]);

    // A key something else has already taken is not ours.
    const taken = press({ ...KEY_B, metaKey: true, defaultPrevented: true });
    expect([taken.preventDefault.mock.calls.length, hidden(), kept('collapsed')]).toEqual([0, [false, false], null]);

    // An inline rename keeps its draft: while a text field has the focus the key is the field's.
    const fields = [{ tagName: 'INPUT' }, { tagName: 'TEXTAREA' }, { isContentEditable: true }].map((target) => {
      focusIs(holder(target));
      const claimed = press({ ...KEY_B, metaKey: true }, null, holder(target)).preventDefault.mock.calls.length;
      focusIs(null);
      return claimed;
    });
    expect([fields, hidden(), kept('collapsed')]).toEqual([[0, 0, 0], [false, false], null]);

    // One press is one toggle, though both projects listen: the first to take the key claims it. The panel goes from under the focus, and the
    // other toggle takes it, so the keyboard stays where it was.
    expect([press({ ...KEY_B, metaKey: true }).defaultPrevented, hidden(), kept('collapsed')]).toEqual([true, [true, true], '1']);
    expect([focused(toggle('Show sessions')), keys('Show sessions')]).toEqual([true, '⌘B']);
    expect([press({ ...KEY_B, metaKey: true }, '.xterm').defaultPrevented, hidden(), kept('collapsed')]).toEqual([true, [false, false], '0']);
    expect([focused(toggle('Hide sessions')), keys('Hide sessions')]).toEqual([true, '⌘B']);

    // Where Cmd is not the key, Ctrl is, except in the terminal, where Ctrl+B is the shell's own; the tooltips say so.
    vi.stubGlobal('navigator', { platform: 'Win32' });
    expect(keys('Hide sessions')).toBe('CtrlB');
    const refused = [press({ ...KEY_B, metaKey: true }), press({ ...KEY_B, ctrlKey: true, metaKey: true }), press({ ...KEY_B, ctrlKey: true }, '.xterm')];
    expect([refused.map((event) => event.defaultPrevented), hidden()]).toEqual([[false, false, false], [false, false]]);
    expect([press({ ...KEY_B, ctrlKey: true }).defaultPrevented, hidden()]).toEqual([true, [true, true]]);
    expect([focused(toggle('Show sessions')), keys('Show sessions')]).toEqual([true, 'CtrlB']);

    // From the terminal the key works, though the terminal's own input is a textarea, and the focus stays where the owner is typing.
    vi.stubGlobal('navigator', { platform: 'MacIntel' });
    const terminalInput = { tagName: 'TEXTAREA', closest: (selector: string) => (selector.split(',').map((part) => part.trim()).includes('.xterm') ? {} : null) };
    focusIs(holder(terminalInput));
    expect([press({ ...KEY_B, metaKey: true }, '.xterm', terminalInput).defaultPrevented, hidden(), focused(toggle('Hide sessions'))]).toEqual([true, [false, false], false]);
    expect([press({ ...KEY_B, metaKey: true }, '.xterm', terminalInput).defaultPrevented, hidden(), focused(toggle('Show sessions'))]).toEqual([true, [true, true], false]);
    focusIs(null);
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

  it('dragging the panel edge stores the width and fits the terminal once, when the drag ends', async () => {
    const mountBoard = await loadWindow();
    const shown = mountBoard(true, card('p1', 'working'));
    const other = mountBoard(false, card('p1', 'working'));
    shown.screen.fire(shown.row('p1'), 'onClick');
    // The session view mounts with the next render, and what it does as it opens settles within a second.
    void shown.screen.tree;
    vi.advanceTimersByTime(1_000);
    const fits =() => made.hubs.reduce((sum, hub) => sum + hub.fit.mock.calls.length, 0);
    const widthOf = (board: typeof shown) => (board.screen.find((host) => hasClass(host, 'pboard'))!.props.style as Record<string, string>)['--spanel-w'];
    const edge = (name: string, init: Record<string, unknown>) => shown.screen.fire(shown.grip()!, name, { pointerId: 1, ...init });
    // The terminal's own observer sees the layout change each frame, as it does in a browser.
    const layoutMoved = () => made.resizes.forEach((observed) => (observed as (entries: unknown[]) => void)([]));

    const before = fits();
    edge('onPointerDown', { clientX: 300 });
    edge('onPointerMove', { clientX: 340 });
    layoutMoved();
    edge('onPointerMove', { clientX: 350 });
    layoutMoved();
    // The panel follows the pointer; moving it asks nothing of the terminals and tells no other project.
    expect([fits() - before, kept('width'), widthOf(other), widthOf(shown)]).toEqual([0, null, '264px', '314px']);

    edge('onPointerUp', { clientX: 350 });
    const ended = fits();
    expect([ended - before, kept('width'), widthOf(other), shown.grip()!.props['aria-valuenow']]).toEqual([1, '314', '314px', 314]);

    // A little later the terminal follows its box again, as it does for any other change of the window.
    flushFrames();
    void shown.screen.tree;
    layoutMoved();
    expect(fits()).toBeGreaterThan(ended);
  });

  it("Enter on the open session's row, and Escape on a row, leave the open session open and focus its terminal", async () => {
    const board = (await loadWindow())(true, card('p1', 'working'), card('p2', 'idle'));
    board.screen.fire(board.row('p1'), 'onClick');
    void board.screen.tree;
    vi.advanceTimersByTime(1_000);
    const hub = made.hubs[0]!;
    const focusing = () => hub.focus.mock.calls.filter(([id]) => id === 'p1').length;
    const settled = () => {
      void board.screen.tree;
      vi.advanceTimersByTime(1_000);
      return focusing();
    };
    const opened = settled();

    // Enter on a button is a click, unless the row's key handler took the key; the session is already open, and typing should go to it.
    const enter = board.screen.fire(board.row('p1'), 'onKeyDown', { key: 'Enter' });
    if (!enter.prevented) board.screen.fire(board.row('p1'), 'onClick');
    const afterEnter = settled();
    board.screen.fire(board.row('p1'), 'onClick');
    const afterClick = settled();
    board.request('p1');
    const afterPalette = settled();
    expect([afterEnter > opened, afterClick > afterEnter, afterPalette > afterClick, board.session() !== undefined]).toEqual([true, true, true, true]);

    // Escape in the list, on the grip or in the rail is the panel's; anywhere else it goes back to the board. The grip sits beside the panel, not in it.
    const inPanel = press({ key: 'Escape' }, '.spanel');
    const onGrip = press({ key: 'Escape' }, '.spanel-grip');
    expect([inPanel.preventDefault.mock.calls.length, onGrip.preventDefault.mock.calls.length, board.session() !== undefined]).toEqual([0, 0, true]);
    press({ key: 'Escape' });
    expect(board.session()).toBeUndefined();
  });

  it('deleting the open session from the panel keeps the focus in the panel', async () => {
    const deleteFrom = async (focusInside: string) => {
      const board = (await loadWindow())(true, card('p1', 'working'), card('p2', 'idle'));
      board.screen.fire(board.row('p1'), 'onClick');
      void board.screen.tree;
      vi.advanceTimersByTime(1_000);
      // The board's cards sit behind the open session; the one the board would focus when the session closes is this stand-in.
      const boardCard = { focus: vi.fn() };
      const pane = board.screen.find((host) => hasClass(host, 'pb-pane') && host.props.ref !== undefined)!;
      (pane.props.ref as { current: { querySelector: unknown } }).current.querySelector = vi.fn(() => boardCard);

      board.screen.fire(board.row('p1'), 'onContextMenu', { clientX: 40, clientY: 60 });
      const choose = board.screen.all((host) => host.props.role === 'menuitem').find((host) => host.children.some((child) => typeof child === 'string' && child.includes('Delete')))!;
      board.screen.fire(choose, 'onClick');
      const confirm = board.screen.all((host) => host.props.role === 'dialog')[0]!;
      const answer = descendants(confirm).find((host) => host.tag === 'button' && host.children.some((child) => typeof child === 'string' && child.trim() === 'Delete'))!;
      const neighbour = focusProbe(board.row('p2'));
      focusIs(holder({ closest: (selector: string) => (selector.split(',').map((part) => part.trim()).includes(focusInside) ? {} : null) }));
      board.screen.fire(answer, 'onClick');

      // The core drops the card; the open session closes with it.
      link.onMessage!({ type: 'board.snapshot', board: boardOf(card('p2', 'idle')) });
      void board.screen.tree;
      vi.advanceTimersByTime(1_000);
      void board.screen.tree;
      const result = [board.session() === undefined, boardCard.focus.mock.calls.length, neighbour.mock.calls.length > 0];
      focusIs(null);
      board.screen.unmount();
      return result;
    };

    // From the panel the focus stays on the neighbour row; from the terminal (where it was) the board's card takes it, as before.
    expect(await deleteFrom('.spanel')).toEqual([true, 0, true]);
    expect(await deleteFrom('.xterm')).toEqual([true, 1, true]);
  });
});
