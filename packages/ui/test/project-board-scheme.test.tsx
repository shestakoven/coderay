import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_CONTROL } from '@ide/protocol';
import type { BoardView, CardPlanView, CardReviewView, CardView, ClientMessage, HubProject } from '@ide/protocol';
import { ProjectBoard, type OpenRequest } from '../src/shell/ProjectBoard';
import { card } from './board-fixtures';
import { demoSnapshot } from './snapshot';
import { descendants, mountTree, textOf } from './fake-tree';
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
// The hub's send, as the board gave it: what a fitted terminal sends the core.
const hubLink = vi.hoisted(() => ({ send: null as null | ((message: unknown) => boolean) }));

vi.mock('../src/terminal/terminal-hub', () => ({
  TerminalHub: class {
    constructor(send: (message: unknown) => boolean) {
      hubLink.send = send;
    }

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

  it('labels the session\'s permissions in the Settings wording, and not at all for the CLI\'s own settings', () => {
    const label = (permission: CardView['permission']) => {
      const board = mountBoard(card('p1', 'working', { permission }));
      board.open('p1');
      const hosts = board.screen.all((host) => String(host.props.className ?? '').split(' ').includes('bsess-permission'));
      const result = hosts.map((host) => textOf(host));
      board.screen.unmount();
      return result;
    };

    expect([label('cli'), label('edits'), label('all')]).toEqual([[], ['Allow edits, ask before commands'], ['Allow everything']]);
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

  it("Esc anywhere while the open session's scheme is expanded restores the terminal instead of leaving the session", () => {
    const board = mountBoard(card('p1', 'working'));
    const classes = (host: { props: Record<string, unknown> }) => String(host.props.className ?? '').split(' ');
    const maximised = () => classes(board.screen.find((host) => classes(host).includes('bsess-body')) ?? { props: {} }).includes('is-scheme-max');
    board.open('p1');
    board.press(cmdBackslash);
    const expandButton = board.screen.find((host) => host.tag === 'button' && classes(host).includes('scheme-expand'));
    expect(expandButton, 'the pane has an Expand scheme button').toBeDefined();
    board.screen.fire(expandButton!, 'onClick');
    void board.screen.tree;
    expect(maximised()).toBe(true);

    // With no terminal on screen, the key that would leave the session brings it back, wherever the focus is (a blank click leaves it on the page).
    expect([board.press({ key: 'Escape' }).defaultPrevented, board.session() !== undefined, maximised()]).toEqual([true, true, false]);
    // The next one is the old Esc.
    expect([board.press({ key: 'Escape' }).defaultPrevented, board.session()]).toEqual([true, undefined]);
  });

  it('the expanded state is remembered per session with the rest of the scheme memory', () => {
    const board = mountBoard(card('p1', 'working'), card('p2', 'working'));
    const classes = (host: { props: Record<string, unknown> }) => String(host.props.className ?? '').split(' ');
    const maximised = () => classes(board.screen.find((host) => classes(host).includes('bsess-body'))!).includes('is-scheme-max');
    const expandButton = () => board.screen.find((host) => host.tag === 'button' && classes(host).includes('scheme-expand'));
    const opened = () => board.pane() !== undefined;

    board.open('p1');
    board.press(cmdBackslash);
    expect(expandButton(), 'the pane has an Expand scheme button').toBeDefined();
    board.screen.fire(expandButton()!, 'onClick');
    void board.screen.tree;
    expect([opened(), maximised()]).toEqual([true, true]);

    // Another session has a memory of its own, and this one is still there when the owner comes back.
    board.open('p2');
    expect([opened(), maximised()]).toEqual([false, false]);
    board.press(cmdBackslash);
    expect([opened(), maximised()]).toEqual([true, false]);
    board.open('p1');
    expect([opened(), maximised()]).toEqual([true, true]);

    // Closing the pane, by its shortcut, leaves it not expanded when it opens again.
    board.press(cmdBackslash);
    expect([opened(), maximised()]).toEqual([false, false]);
    board.press(cmdBackslash);
    expect([opened(), maximised()]).toEqual([true, false]);
  });

  it('keeps what the pane asked about in a review through a tab switch and a closed pane', () => {
    const plan: CardPlanView = {
      id: 'plan-1', revision: 1, title: 'Add retries', summary: 'Retry failed sends', parts: [], links: [], status: 'approved', editedBeforeAnswer: [], worktreeOutside: false,
      indexReady: true, gitless: false, proposedAt: 100, decidedAt: 150,
    };
    const review: CardReviewView = {
      id: 'review-1', source: 'agent', summary: 'Retries added', links: [], planId: 'plan-1', status: 'pending', spanFrom: 0, computedAt: 200, decidedAt: null, worktreeOutside: false, gitless: false,
      files: [{ path: 'packages/protocol/src/settings.ts', op: '~', added: 1, removed: 0, binary: false, tooLarge: false, kind: 'off-plan', alsoChangedBy: null }],
    };
    const board = mountBoard(card('p1', 'needs-you', { control: { ...EMPTY_CONTROL, plan, review } }));
    board.open('p1');
    const tab = (name: string) => board.screen.all((host) => host.props.role === 'tab').find((host) => textOf(host).trim() === name);
    const click = (host: ReturnType<typeof tab>) => {
      board.screen.fire(host!, 'onClick');
      void board.screen.tree;
    };
    const asks = () => board.screen.all((host) => host.tag === 'button' && /^Ask(ed| why)$/.test(textOf(host).trim()));

    click(tab('Review'));
    expect(asks().map((host) => textOf(host).trim())).toEqual(['Ask why']);
    click(asks()[0]);
    const requestId = (board.sent().find((message) => message.type === 'board.review.answer') as { requestId: string }).requestId;
    link.onMessage!({ type: 'board.control.result', requestId, error: null });
    expect(asks().map((host) => textOf(host).trim())).toEqual(['Asked']);

    // To the plan and back: the question was asked, and is not offered again.
    click(tab('Plan'));
    click(tab('Review'));
    expect(asks().map((host) => textOf(host).trim())).toEqual(['Asked']);
    expect(String(asks()[0]!.props['aria-disabled'])).toBe('true');

    // The pane closed and opened again.
    expect(board.press(cmdBackslash).defaultPrevented).toBe(true);
    expect(board.pane()).toBeUndefined();
    board.press(cmdBackslash);
    expect(board.pane()).toBeDefined();
    click(tab('Review'));
    expect(asks().map((host) => textOf(host).trim())).toEqual(['Asked']);
  });
});

describe('ProjectBoard and an account switch', () => {
  it("tells a refused switch in the toast while the session stays open, and no other request's error", () => {
    const board = mountBoard(card('p1', 'idle', { engine: 'claude', accountId: null, engineSessionId: 'sess-1' }));
    link.onMessage!({
      type: 'settings.snapshot',
      settings: {
        servers: [], externalEdits: { ideServers: false, trust: false, trustApproves: [] }, policy: { externalEdits: { ide: false, project: false } },
        backgroundAi: { onboarded: true },
        accounts: { engines: [{ engine: 'claude', activeId: null, accounts: [{ id: 'a1', email: 'ann@x.test', createdAt: 1 }] }] },
      },
    });
    board.open('p1');
    const toast = () => board.screen.find((host) => String(host.props.className ?? '').split(' ').includes('pb-toast'));
    const trigger = board.screen.all((host) => host.props['aria-haspopup'] === 'menu').find((host) => textOf(host).includes('System'))!;
    board.screen.fire(trigger, 'onClick');
    board.screen.fire(board.screen.all((host) => String(host.props.role).startsWith('menuitem')).find((host) => textOf(host).includes('ann@x.test'))!, 'onClick');
    const ask = board.sent().find((message) => message.type === 'board.session.switch-account') as { requestId: string } | undefined;
    expect(ask).toMatchObject({ type: 'board.session.switch-account', cardId: 'p1', accountId: 'a1' });

    link.onMessage!({ type: 'board.error', requestId: 'someone-else', message: 'Another failure' });
    expect([toast(), board.session() !== undefined]).toEqual([undefined, true]);
    link.onMessage!({ type: 'board.error', requestId: ask!.requestId, message: 'Could not carry the conversation to ann@x.test: No transcript for this session.' });
    expect([toast() && textOf(toast()!), board.session() !== undefined]).toEqual([
      ['Could not carry the conversation to ann@x.test: No transcript for this session.'].join(''), true,
    ]);
  });

  it('a restart sends board.session.reload with the last fitted size, and a refused one shows its message as a toast even while a session is open', () => {
    const board = mountBoard(card('p1', 'working', { title: 'First', titleSource: 'owner', engineSessionId: 'sess-1' }), card('p2', 'working', { title: 'Second', titleSource: 'owner' }));
    const toast = () => board.screen.find((host) => String(host.props.className ?? '').split(' ').includes('pb-toast'));
    const reloads = () => board.sent().flatMap((message) => (message.type === 'board.session.reload' ? [message] : []));
    const restart = () => {
      const item = board.screen.all((host) => host.props.role === 'menuitem').find((host) => textOf(host).replace(/(F2|⌫)$/, '') === 'Restart');
      expect(item, 'the menu offers Restart').toBeDefined();
      board.screen.fire(item!, 'onClick');
    };

    // From a row of the panel, with the terminal last fitted at 150 x 40.
    hubLink.send!({ type: 'terminal.resize', id: 'p2', cols: 150, rows: 40 });
    const panel = board.screen.find((host) => host.tag === 'aside' && String(host.props.className ?? '').split(' ').includes('spanel'))!;
    board.screen.fire(descendants(panel).find((host) => host.props['aria-label'] === 'Actions for Second')!, 'onClick');
    restart();
    expect(reloads()).toEqual([{ type: 'board.session.reload', requestId: expect.any(String), cardId: 'p2', cols: 150, rows: 40 }]);

    // From the open session's title menu: the error that answers it is told although the session stays open, and no other request's error is.
    board.open('p1');
    board.screen.fire(board.screen.all((host) => host.props['aria-haspopup'] === 'menu').find((host) => textOf(host).includes('First'))!, 'onClick');
    restart();
    const ask = reloads()[1];
    expect(ask).toMatchObject({ type: 'board.session.reload', cardId: 'p1', cols: expect.any(Number), rows: expect.any(Number) });
    // The open session sends the size of its own terminal, not the one last fitted.
    expect(ask).not.toMatchObject({ cols: 150, rows: 40 });
    expect(ask!.requestId).not.toBe(reloads()[0]!.requestId);

    link.onMessage!({ type: 'board.error', requestId: 'someone-else', message: 'Another failure' });
    expect([toast(), board.session() !== undefined]).toEqual([undefined, true]);
    link.onMessage!({ type: 'board.error', requestId: ask!.requestId, message: 'claude is not installed.' });
    expect([toast() && textOf(toast()!), board.session() !== undefined]).toEqual(['claude is not installed.', true]);
  });

  // Two running cards, restarted from the panel's row menus.
  function mountRestarts() {
    const board = mountBoard(card('p1', 'working', { title: 'First', titleSource: 'owner' }), card('p2', 'working', { title: 'Second', titleSource: 'owner' }));
    const toast = () => board.screen.find((host) => String(host.props.className ?? '').split(' ').includes('pb-toast'));
    const reloads = () => board.sent().flatMap((message) => (message.type === 'board.session.reload' ? [message] : []));
    const restart = (title: string) => {
      const panel = board.screen.find((host) => host.tag === 'aside' && String(host.props.className ?? '').split(' ').includes('spanel'))!;
      board.screen.fire(descendants(panel).find((host) => host.props['aria-label'] === `Actions for ${title}`)!, 'onClick');
      const item = board.screen.all((host) => host.props.role === 'menuitem').find((host) => textOf(host).replace(/(F2|⌫)$/, '') === 'Restart');
      expect(item, 'the menu offers Restart').toBeDefined();
      board.screen.fire(item!, 'onClick');
    };
    return { board, toast, reloads, restart };
  }

  it('a second Restart for a card that is already restarting is ignored until its reply or error', () => {
    const { reloads, restart } = mountRestarts();
    const cards = () => reloads().map((message) => message.cardId);

    restart('First');
    restart('First');
    expect(cards()).toEqual(['p1']);
    // Another card is not held back.
    restart('Second');
    expect(cards()).toEqual(['p1', 'p2']);

    link.onMessage!({ type: 'board.session.started', requestId: reloads()[0]!.requestId, cardId: 'p1' });
    restart('First');
    restart('First');
    expect(cards()).toEqual(['p1', 'p2', 'p1']);

    link.onMessage!({ type: 'board.error', requestId: reloads()[2]!.requestId, message: 'That card no longer exists.' });
    restart('First');
    expect(cards()).toEqual(['p1', 'p2', 'p1', 'p1']);

    // The reply to the second card's restart never came: it is still held, until the socket closes, which no reply can cross.
    restart('Second');
    expect(cards()).toEqual(['p1', 'p2', 'p1', 'p1']);
    link.onStatus!('closed');
    link.onStatus!('open');
    restart('Second');
    expect(cards()).toEqual(['p1', 'p2', 'p1', 'p1', 'p2']);
  });

  it('a restart with no connection shows the not connected toast', () => {
    const { toast, reloads, restart } = mountRestarts();
    link.send.mockImplementation(() => false);

    restart('First');
    expect(toast() && textOf(toast()!)).toContain('Not connected');
    expect(reloads()).toHaveLength(1);

    // Nothing is left waiting for a reply that cannot come.
    link.send.mockImplementation(() => true);
    restart('First');
    expect(reloads()).toHaveLength(2);
  });

  it('opens a session chosen in the palette while the Overview tab is shown', () => {
    const state = { openRequest: null as OpenRequest | null };
    function Harness() {
      return <ProjectBoard project={project} token="x" active settingsRequest={0} openRequest={state.openRequest} onBadge={noop} onBusy={noop} onStatus={noop} onReview={noop} onLimits={noop} />;
    }
    const screen = mountTree(<Harness />);
    link.onStatus!('open');
    link.onMessage!({ type: 'board.snapshot', board: boardOf(card('p1', 'idle')) });
    link.onMessage!({ type: 'map.snapshot', snapshot: { ...demoSnapshot(), overview: { groups: [{ id: 'g' }] } as never } });
    const tab = (name: string) => screen.all((host) => host.props.role === 'tab').find((host) => textOf(host).trim() === name)!;
    const selected = () => ['Board', 'Overview'].map((name) => String(tab(name).props['aria-selected']));
    const session = () => screen.find((host) => String(host.props.className ?? '').split(' ').includes('bsess'));
    const current = () => String(screen.find((host) => host.props['data-card-id'] === 'p1' && host.props['aria-current'] !== undefined)?.props['aria-current']);

    screen.fire(tab('Overview'), 'onClick');
    expect([selected(), session()]).toEqual([['false', 'true'], undefined]);
    state.openRequest = { projectId: 'proj', cardId: 'p1', seq: 1 };
    void screen.tree;
    // The session is the main area now: no view is selected, and the list marks the session as the current one.
    expect([selected(), session() !== undefined, current()]).toEqual([['false', 'false'], true, 'true']);
  });
});

describe('ProjectBoard header', () => {
  it('the project header shows a colour dot only for a coloured project', () => {
    // The dot is an element with class tag-dot and data-tag, in the sessions panel's head (.spanel-head) before the name (h1.spanel-name).
    const classesOf = (host: { props: Record<string, unknown> }) => String(host.props.className ?? '').split(' ');
    const headerOf = (shown: HubProject) => {
      const screen = mountTree(<ProjectBoard project={shown} token="x" active settingsRequest={0} onBadge={noop} onBusy={noop} onStatus={noop} onReview={noop} onLimits={noop} />);
      link.onStatus!('open');
      link.onMessage!({ type: 'board.snapshot', board: boardOf(card('p1', 'idle')) });
      const head = screen.find((host) => classesOf(host).includes('spanel-head'))!;
      const inHead = [head, ...descendants(head)];
      const dots = inHead.filter((host) => classesOf(host).includes('tag-dot'));
      return { dots: dots.map((host) => host.props['data-tag']), dotBeforeName: inHead.findIndex((host) => classesOf(host).includes('tag-dot')) < inHead.findIndex((host) => classesOf(host).includes('spanel-name')) };
    };

    expect(headerOf({ ...project, color: null })).toMatchObject({ dots: [] });
    expect(headerOf({ ...project, color: 'teal' })).toEqual({ dots: ['teal'], dotBeforeName: true });
  });
});
