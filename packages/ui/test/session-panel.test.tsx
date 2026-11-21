import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_CONTROL } from '@ide/protocol';
import type { BoardClientMessage, BoardView, CardPlanView, CardView, HubProject } from '@ide/protocol';
import type { ConnectionStatus } from '../src/net/socket';
import type { ProjectViewMode } from '../src/shell/project-views';
import { SessionPanel, type SessionPanelProps } from '../src/shell/SessionPanel';
import { board, card } from './board-fixtures';
import { descendants, mountTree, textOf, type Host } from './fake-tree';

// No DOM here, so the panel's host elements are read and driven directly. Contract the panel keeps for that:
// - the root is <aside class="spanel" aria-label="Sessions"> (+ class is-collapsed when collapsed); a session row is a <button class="spanel-row" data-card-id>
//   inside an <li> of a <ul> of its column's <section aria-labelledby>, with its <button class="spanel-more"> as the row's sibling; the collapsed rail
//   has <button class="spanel-dot" data-card-id aria-label=title>.
// - the card menu is the existing CardMenu rendered inside the panel (no portal): an element with role="menu", role="menuitem" items, a colour row of
//   role="menuitemradio" swatches named by aria-label. It opens on the more button's onClick, on onContextMenu of the row (or an ancestor), or on the
//   ContextMenu key / Shift+F10 in the row's onKeyDown.
// - a key press is handled on onKeyDown of the row (or an ancestor); the row is the event's target, whose dataset.cardId is the card id. Enter and Space
//   may also be left to the browser, which clicks a button for them: the tests click for a key the handler did not prevent.
// - the focus moves by calling focus() on the node a row's ref holds (an object ref or a callback ref; a view tab's too), never through the document.
// - the list (div.spanel-list) carries the hint on the keys, once: its aria-describedby names an element of the panel; a row has none. In the rail the
//   project views are <button aria-label="Board|Overview|C4"> between the New session button and the dots, the shown one aria-current="page".
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const noop = () => undefined;

// The card menu reads Node, window and document when it opens.
class FakeNode {}

beforeEach(() => {
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('window', {
    addEventListener: noop, removeEventListener: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, innerWidth: 1280, innerHeight: 800,
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args), clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => globalThis.clearTimeout(id),
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('document', { addEventListener: noop, removeEventListener: noop, activeElement: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const PROJECT: HubProject = { id: 'p-ide', root: '/code/ide', name: 'ide', state: 'running', port: 4000, token: 'token', error: null, color: null };

const classesOf = (host: Host): string[] => String(host.props.className ?? '').split(' ');
const hasClass = (host: Host, name: string): boolean => classesOf(host).includes(name);
const within = (host: Host, name: string): Host[] => descendants(host).filter((entry) => hasClass(entry, name));
const isTrue = (value: unknown): boolean => String(value) === 'true';
const labelOf = (host: Host): string => host.children.filter((child) => typeof child === 'string' || child.tag !== 'kbd').map(textOf).join('').trim();
const idOf = (host: Host): string => String(host.props['data-card-id']);

/** A heading's own words, without the count that may sit inside it. */
const ownText = (host: Host): string => host.children.filter((child) => typeof child === 'string' || !hasClass(child, 'spanel-count')).map(textOf).join('').trim();

const STATUSES = ['needs-you', 'working', 'unread', 'idle', 'stopped', 'failed'];

const PENDING_PLAN: CardPlanView = {
  id: 'plan-1', revision: 1, title: 'Plan', summary: '', parts: [], links: [], status: 'pending', editedBeforeAnswer: [], worktreeOutside: false, indexReady: true, gitless: false, proposedAt: 1, decidedAt: null,
};

/** One column holding these cards. */
const columnOf = (...cards: CardView[]): BoardView => ({
  columns: [{ id: 'col-doing', name: 'Doing', cardIds: cards.map((entry) => entry.id) }],
  cards: Object.fromEntries(cards.map((entry) => [entry.id, entry])),
});

function mountPanel(extra: Partial<SessionPanelProps> = {}) {
  const calls = {
    onOpen: vi.fn<(cardId: string) => void>(),
    onView: vi.fn<(view: ProjectViewMode) => void>(),
    onNewSession: vi.fn<(columnId: string) => void>(),
    onToggleCollapsed: vi.fn<() => void>(),
    onRestart: vi.fn<(cardId: string, size?: { cols: number; rows: number }) => void>(),
    send: vi.fn<(message: BoardClientMessage) => boolean>(() => true),
  };
  const props: SessionPanelProps = {
    project: PROJECT, name: 'IDE', branch: 'main', board: board(), openId: null, view: 'board', views: ['board'], unavailable: () => false, connection: 'open',
    models: [], accounts: [], accountLabel: () => null, tabId: (entry) => `tab-${entry}`, paneId: (entry) => `pane-${entry}`, collapsed: false, ...calls, ...extra,
  };
  const screen = mountTree(<SessionPanel {...props} />);
  const rows = (): Host[] => screen.all((host) => host.tag === 'button' && hasClass(host, 'spanel-row'));
  const row = (id: string): Host => rows().find((host) => idOf(host) === id)!;
  const tabs = (): Host[] => screen.all((host) => host.props.role === 'tab');
  const tab = (label: string): Host => tabs().find((host) => textOf(host).trim() === label)!;
  const menu = (): Host | undefined => screen.find((host) => host.props.role === 'menu');
  const items = (): string[] => screen.all((host) => host.props.role === 'menuitem').map(labelOf);
  return { screen, rows, row, tabs, tab, menu, items, ...calls };
}

// Enter and Space on a button: the browser clicks it unless the key handler took the key, so the test does the same.
function press(screen: ReturnType<typeof mountPanel>['screen'], host: Host, key: 'Enter' | ' '): void {
  const { prevented } = screen.fire(host, 'onKeyDown', { key, code: key === ' ' ? 'Space' : 'Enter' });
  if (!prevented) screen.fire(host, 'onClick');
}

/** Puts a node of the test's into the row's ref, so the focus() calls on it can be told apart. */
function focusProbe(host: Host) {
  const focus = vi.fn();
  const ref = host.props.ref as ((node: unknown) => void) | { current: unknown } | undefined;
  expect(ref, `${String(host.props['data-card-id'] ?? host.props.id ?? host.tag)} keeps its node in a ref`).toBeDefined();
  const node = { focus, scrollIntoView: vi.fn(), blur: vi.fn() };
  if (typeof ref === 'function') ref(node);
  else ref!.current = node;
  return focus;
}

describe('SessionPanel sessions', () => {
  it('groups the sessions under their column titles with counts, in column order, and leaves out empty columns', () => {
    const { screen } = mountPanel();
    const sections = screen.all((host) => host.tag === 'section');
    const groups = sections.map((section) => {
      const heading = descendants(section).find((host) => host.tag === 'h3')!;
      const items = descendants(section).filter((host) => host.tag === 'li');
      return {
        title: ownText(heading),
        count: textOf(within(section, 'spanel-count')[0]!),
        labelledBy: section.props['aria-labelledby'] === heading.props.id && Boolean(heading.props.id),
        cards: items.map((item) => idOf(within(item, 'spanel-row')[0]!)),
        listed: items.every((item) => item.parent?.tag === 'ul'),
      };
    });

    expect(groups).toEqual([
      { title: 'To do', count: '3', labelledBy: true, cards: ['t1', 't2', 't3'], listed: true },
      { title: 'In progress', count: '1', labelledBy: true, cards: ['p1'], listed: true },
      { title: 'Done', count: '2', labelledBy: true, cards: ['d1', 'd2'], listed: true },
    ]);
    expect(new Set(sections.map((section) => section.props['aria-labelledby'])).size).toBe(3);
  });

  it('a row shows the colour tag, the status dot, the title, the state and the engine, and only the open session is current', () => {
    const view = columnOf(
      card('a', 'idle', { title: 'Fix login', color: 'teal', engine: 'claude', control: { ...EMPTY_CONTROL, context: { used: 131_400, window: 200_000 } } }),
      card('b', 'needs-you', { title: 'Refactor the whole session board and its menus so the long title is cut', engine: 'codex' }),
      card('c', 'idle', { title: 'Plan it', engine: 'claude', control: { ...EMPTY_CONTROL, plan: PENDING_PLAN, context: { used: 5_000, window: null } } }),
      card('d', 'stopped', { title: 'Old shell', engine: 'shell' }),
      card('e', 'working', { title: 'Docs', color: 'red', engine: 'claude' }),
    );
    const { rows } = mountPanel({ board: view, openId: 'e' });
    const shown = rows().map((host) => {
      const dot = within(host, 'bdot')[0]!;
      const state = within(host, 'spanel-state')[0];
      const meta = textOf(within(host, 'spanel-meta')[0]!);
      return {
        id: idOf(host),
        tag: within(host, 'tag-dot')[0]?.props['data-tag'] ?? null,
        dot: STATUSES.find((status) => hasClass(dot, status)),
        title: [textOf(within(host, 'spanel-title')[0]!), within(host, 'spanel-title')[0]!.props.title],
        state: state ? textOf(state) : null,
        engine: ['Claude', 'Codex', 'Terminal'].filter((name) => meta.includes(name)),
        percent: /(\d+)%/.exec(meta)?.[1] ?? null,
        current: host.props['aria-current'] === undefined ? null : String(host.props['aria-current']),
      };
    });

    expect(shown).toEqual([
      { id: 'a', tag: 'teal', dot: 'idle', title: ['Fix login', 'Fix login'], state: null, engine: ['Claude'], percent: '66', current: null },
      {
        id: 'b', tag: null, dot: 'needs-you', title: ['Refactor the whole session board and its menus so the long title is cut', 'Refactor the whole session board and its menus so the long title is cut'],
        state: 'Needs you', engine: ['Codex'], percent: null, current: null,
      },
      { id: 'c', tag: null, dot: 'idle', title: ['Plan it', 'Plan it'], state: 'Plan ready · stops by instruction', engine: ['Claude'], percent: null, current: null },
      { id: 'd', tag: null, dot: 'stopped', title: ['Old shell', 'Old shell'], state: 'Stopped', engine: ['Terminal'], percent: null, current: null },
      { id: 'e', tag: 'red', dot: 'working', title: ['Docs', 'Docs'], state: 'Working', engine: ['Claude'], percent: null, current: 'true' },
    ]);
    expect(mountPanel({ board: view, openId: null }).rows().map((host) => host.props['aria-current'])).toEqual([undefined, undefined, undefined, undefined, undefined]);
    // A row does not read the long hint again each time it takes the focus: the list carries it.
    expect(rows().map((host) => host.props['aria-describedby'])).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it('clicking a row, and Enter or Space on it, opens the session', () => {
    const { screen, row, onOpen, onView, send } = mountPanel();

    screen.fire(row('t2'), 'onClick');
    expect(onOpen.mock.calls).toEqual([['t2']]);
    press(screen, row('t3'), 'Enter');
    press(screen, row('p1'), ' ');
    expect(onOpen.mock.calls).toEqual([['t2'], ['t3'], ['p1']]);
    expect([onView.mock.calls.length, send.mock.calls.length]).toEqual([0, 0]);
  });

  it('the rows are one tab stop and the arrow keys, Home and End move the focus across the columns', () => {
    const stops = (extra: Partial<SessionPanelProps> = {}) => mountPanel(extra).rows().map((host) => host.props.tabIndex);

    expect(stops()).toEqual([0, -1, -1, -1, -1, -1]);
    expect(stops({ openId: 'p1' })).toEqual([-1, -1, -1, 0, -1, -1]);
    expect(stops({ openId: 'gone' })).toEqual([0, -1, -1, -1, -1, -1]);

    // The hint on the keys is the list's, once: an element the list points to, and nothing else in the panel points anywhere.
    const hinted = mountPanel();
    const list = hinted.screen.find((host) => hasClass(host, 'spanel-list'))!;
    const hint = hinted.screen.find((host) => host.props.id !== undefined && host.props.id === list.props['aria-describedby']);
    expect([typeof list.props['aria-describedby'], hint !== undefined && /Enter/.test(textOf(hint)), hinted.screen.all((host) => host.props['aria-describedby'] !== undefined).length]).toEqual(['string', true, 1]);

    const { screen, rows, onOpen, onView, send } = mountPanel({ openId: 'p1' });
    const move = (from: string, key: string) => {
      const hosts = rows();
      const probes = hosts.map((host) => [idOf(host), focusProbe(host)] as const);
      const { prevented } = screen.fire(hosts.find((host) => idOf(host) === from)!, 'onKeyDown', { key });
      return [from, key, probes.filter(([, focus]) => focus.mock.calls.length > 0).map(([id]) => id), prevented];
    };

    // The empty Review column between p1 and d1 is stepped over.
    expect([
      move('t2', 'ArrowDown'), move('t3', 'ArrowDown'), move('p1', 'ArrowDown'), move('d1', 'ArrowUp'), move('t2', 'Home'), move('t2', 'End'),
    ]).toEqual([
      ['t2', 'ArrowDown', ['t3'], true], ['t3', 'ArrowDown', ['p1'], true], ['p1', 'ArrowDown', ['d1'], true],
      ['d1', 'ArrowUp', ['p1'], true], ['t2', 'Home', ['t1'], true], ['t2', 'End', ['d2'], true],
    ]);
    expect([onOpen.mock.calls.length, onView.mock.calls.length, send.mock.calls.length]).toEqual([0, 0, 0]);
    expect(rows().filter((host) => host.props.tabIndex === 0)).toHaveLength(1);
  });

  it('the more button and a right-click open the card menu of that session, and a menu action sends its board message', () => {
    const more = (screen: ReturnType<typeof mountPanel>['screen'], title: string) => screen.find((host) => host.props['aria-label'] === `Actions for ${title}`)!;

    const first = mountPanel();
    const button = more(first.screen, 'Session p1');
    expect([hasClass(button, 'spanel-more'), button.props['aria-haspopup'], isTrue(button.props['aria-expanded'])]).toEqual([true, 'menu', false]);
    first.screen.fire(button, 'onClick');
    expect([first.menu()?.props['aria-label'], first.items(), isTrue(more(first.screen, 'Session p1').props['aria-expanded'])]).toEqual([
      'Session p1 actions', ['Rename', 'Restart', 'Stop', 'Delete'], true,
    ]);
    first.screen.fire(first.screen.all((host) => host.props.role === 'menuitem').find((host) => labelOf(host) === 'Stop')!, 'onClick');
    expect([first.send.mock.calls, first.menu(), first.onOpen.mock.calls.length]).toEqual([[[{ type: 'board.session.stop', cardId: 'p1' }]], undefined, 0]);

    const second = mountPanel();
    const { prevented } = second.screen.fire(second.row('t2'), 'onContextMenu', { clientX: 40, clientY: 60 });
    expect([prevented, second.menu()?.props['aria-label']]).toEqual([true, 'Session t2 actions']);
    second.screen.fire(second.screen.all((host) => host.props.role === 'menuitemradio').find((host) => host.props['aria-label'] === 'Pink')!, 'onClick');
    expect([second.send.mock.calls, second.menu(), second.onOpen.mock.calls.length]).toEqual([[[{ type: 'board.card.color', cardId: 't2', color: 'pink' }]], undefined, 0]);

    // The keyboard opens the menu of the focused row: the ContextMenu key, and Shift+F10 where there is no such key. A stopped session has no Stop.
    const third = mountPanel();
    third.screen.fire(third.row('d1'), 'onKeyDown', { key: 'ContextMenu' });
    expect([third.menu()?.props['aria-label'], third.items()]).toEqual(['Session d1 actions', ['Rename', 'Delete']]);
    const fourth = mountPanel();
    fourth.screen.fire(fourth.row('t1'), 'onKeyDown', { key: 'F10', shiftKey: true });
    expect([fourth.menu()?.props['aria-label'], fourth.items()]).toEqual(['Session t1 actions', ['Rename', 'Restart', 'Stop', 'Delete']]);
  });

  it("Restart in a row's menu calls onRestart with the card id and the row keeps the focus", () => {
    const { screen, onRestart, onOpen, send, menu } = mountPanel();
    screen.fire(screen.find((host) => host.props['aria-label'] === 'Actions for Session p1')!, 'onClick');
    // One read of the tree: the probe stays in the row's ref until the next read, which the click does not make.
    const hosts = descendants(screen.tree);
    const restart = hosts.find((host) => host.props.role === 'menuitem' && labelOf(host) === 'Restart');
    expect(restart, 'the menu of a running session offers Restart').toBeDefined();
    const focus = focusProbe(hosts.find((host) => host.tag === 'button' && hasClass(host, 'spanel-row') && idOf(host) === 'p1')!);

    screen.fire(restart!, 'onClick');

    // The panel does not talk to the core for this: the board that owns the terminal's size does.
    expect([onRestart.mock.calls.map(([id]) => id), send.mock.calls, onOpen.mock.calls.length, menu(), focus.mock.calls.length]).toEqual([['p1'], [], 0, undefined, 1]);
  });

  it('the menu renames a session, and deletes it only after a confirm', () => {
    const { screen, row, send } = mountPanel();
    const choose = (label: string) => screen.fire(screen.all((host) => host.props.role === 'menuitem').find((host) => labelOf(host) === label)!, 'onClick');
    const input = () => screen.find((host) => host.tag === 'input');
    const dialog = () => screen.find((host) => host.props.role === 'dialog');
    const answer = (label: string) => screen.fire(descendants(dialog()!).find((host) => host.tag === 'button' && labelOf(host) === label)!, 'onClick');
    const menuOf = (id: string) => screen.fire(row(id), 'onContextMenu', { clientX: 40, clientY: 60 });

    menuOf('t2');
    choose('Rename');
    expect(input()?.props.value ?? input()?.props.defaultValue).toBe('Session t2');
    screen.type(input()!, 'Fix login');
    screen.fire(input()!, 'onKeyDown', { key: 'Enter' });
    expect([send.mock.calls, input()]).toEqual([[[{ type: 'board.card.rename', cardId: 't2', title: 'Fix login' }]], undefined]);

    // A title nobody changed is not a rename.
    menuOf('t2');
    choose('Rename');
    screen.fire(input()!, 'onKeyDown', { key: 'Enter' });
    expect([send.mock.calls.length, input()]).toEqual([1, undefined]);

    menuOf('t3');
    choose('Delete');
    expect([dialog() !== undefined, send.mock.calls.length]).toEqual([true, 1]);
    answer('Cancel');
    expect([dialog(), send.mock.calls.length]).toEqual([undefined, 1]);
    menuOf('t3');
    choose('Delete');
    answer('Delete');
    expect([send.mock.calls.at(-1), dialog()]).toEqual([[{ type: 'board.card.delete', cardId: 't3' }], undefined]);
  });
});

describe('SessionPanel list states', () => {
  it('New session starts in the first column and is disabled while the board loads', () => {
    const newButton = (screen: ReturnType<typeof mountPanel>['screen']) => screen.find((host) => host.tag === 'button' && hasClass(host, 'spanel-new'))!;

    const ready = mountPanel();
    expect([textOf(newButton(ready.screen)).trim(), newButton(ready.screen).props['aria-label'], Boolean(newButton(ready.screen).props.disabled)]).toEqual(['New session', 'New session', false]);
    ready.screen.fire(newButton(ready.screen), 'onClick');
    expect(ready.onNewSession.mock.calls).toEqual([['col-todo']]);

    // The first column is the one that is first, with sessions in it or not.
    const view: BoardView = { columns: [{ id: 'col-a', name: 'Backlog', cardIds: [] }, { id: 'col-b', name: 'Doing', cardIds: ['x'] }], cards: { x: card('x', 'idle') } };
    const emptyFirst = mountPanel({ board: view });
    emptyFirst.screen.fire(newButton(emptyFirst.screen), 'onClick');
    expect(emptyFirst.onNewSession.mock.calls).toEqual([['col-a']]);

    const loading = mountPanel({ board: null });
    const noColumns = mountPanel({ board: { columns: [], cards: {} } });
    expect([newButton(loading.screen), newButton(noColumns.screen)].map((host) => Boolean(host.props.disabled))).toEqual([true, true]);
  });

  it('shows skeleton rows while loading and a line to start one when the board has no sessions', () => {
    const state = (extra: Partial<SessionPanelProps>) => {
      const { screen, rows } = mountPanel(extra);
      const list = screen.find((host) => hasClass(host, 'spanel-list'))!;
      const empty = screen.all((host) => hasClass(host, 'spanel-empty'));
      return { busy: isTrue(list.props['aria-busy']), skeletons: within(list, 'spanel-skel').length, rows: rows().length, sections: screen.all((host) => host.tag === 'section').length, empty: empty.map((host) => [host.tag, textOf(host)]) };
    };
    const noCards: BoardView = { columns: board().columns.map((column) => ({ ...column, cardIds: [] })), cards: {} };

    expect(state({ board: null })).toEqual({ busy: true, skeletons: 3, rows: 0, sections: 0, empty: [] });
    expect(state({ board: noCards })).toEqual({ busy: false, skeletons: 0, rows: 0, sections: 0, empty: [['p', 'No sessions yet. New session starts one.']] });
    expect(state({})).toEqual({ busy: false, skeletons: 0, rows: 6, sections: 3, empty: [] });
  });
});

describe('SessionPanel frame', () => {
  it('lists the project views as tabs with Board selected when no session is open, disables Overview with its tooltip, and calls onView', () => {
    const views: ProjectViewMode[] = ['board', 'overview', 'c4'];
    const unavailable = (entry: ProjectViewMode) => entry === 'overview';
    const shown = (extra: Partial<SessionPanelProps>) => {
      const mounted = mountPanel({ views, unavailable, ...extra });
      return { ...mounted, selected: mounted.tabs().map((host) => isTrue(host.props['aria-selected'])), stops: mounted.tabs().filter((host) => host.props.tabIndex === 0).length };
    };

    const idle = shown({});
    const list = idle.screen.find((host) => host.props.role === 'tablist')!;
    expect(list.props['aria-label']).toBe('Project view');
    expect(idle.tabs().map((host) => [textOf(host).trim(), host.props.id, isTrue(host.props['aria-disabled']), host.props.title ?? null])).toEqual([
      ['Board', 'tab-board', false, null],
      ['Overview', 'tab-overview', true, 'Turn on background AI in Settings to see the overview'],
      ['C4', 'tab-c4', false, null],
    ]);
    expect([idle.tab('Board').props['aria-controls'], idle.selected, idle.tabs().map((host) => host.props.tabIndex)]).toEqual(['pane-board', [true, false, false], [0, -1, -1]]);

    // A session in the main area: Board is not the shown view, and the list still has its one tab stop.
    const session = shown({ openId: 'p1' });
    expect([session.selected, session.stops]).toEqual([[false, false, false], 1]);
    const c4 = shown({ view: 'c4' });
    expect([c4.selected, c4.tabs().map((host) => host.props.tabIndex), c4.tab('C4').props['aria-controls']]).toEqual([[false, false, true], [-1, -1, 0], 'pane-c4']);

    idle.screen.fire(idle.tab('Overview'), 'onClick');
    expect(idle.onView).not.toHaveBeenCalled();
    idle.screen.fire(idle.tab('C4'), 'onClick');
    session.screen.fire(session.tab('Board'), 'onClick');
    expect([idle.onView.mock.calls, session.onView.mock.calls]).toEqual([[['c4']], [['board']]]);

    // Up and Down move the focus, step over the disabled Overview and wrap round; nothing is selected by them, so a keyboard user passing over
    // Overview does not close the open session.
    const arrow = (from: string, key: string, extra: Partial<SessionPanelProps> = {}) => {
      const mounted = shown(extra);
      const hosts = mounted.tabs();
      const probes = hosts.map((host) => [textOf(host).trim(), focusProbe(host)] as const);
      const { prevented } = mounted.screen.fire(hosts.find((host) => textOf(host).trim() === from)!, 'onKeyDown', { key });
      return [mounted.onView.mock.calls, probes.filter(([, focus]) => focus.mock.calls.length > 0).map(([label]) => label), prevented];
    };
    expect([arrow('Board', 'ArrowDown'), arrow('C4', 'ArrowUp'), arrow('C4', 'ArrowDown'), arrow('Board', 'ArrowUp')]).toEqual([
      [[], ['C4'], true], [[], ['Board'], true], [[], ['Board'], true], [[], ['C4'], true],
    ]);

    // With every view available Down and Up part ways: Down from Board is Overview, Up is C4.
    const open = { unavailable: () => false, openId: 'p1' };
    expect([arrow('Board', 'ArrowDown', open), arrow('Board', 'ArrowUp', open)]).toEqual([[[], ['Overview'], true], [[], ['C4'], true]]);

    // Enter and Space select, a disabled view stays unselected.
    const select = (label: string, key: 'Enter' | ' ', extra: Partial<SessionPanelProps> = {}) => {
      const mounted = shown(extra);
      press(mounted.screen, mounted.tab(label), key);
      return mounted.onView.mock.calls;
    };
    expect([select('C4', 'Enter'), select('Board', ' ', { openId: 'p1' }), select('Overview', 'Enter')]).toEqual([[['c4']], [['board']], []]);

    // With nothing else to show, Board is still there: it is the way back from a session.
    expect(shown({ views: ['board'], openId: 'p1' }).tabs().map((host) => textOf(host).trim())).toEqual(['Board']);
  });

  it("shows the project's colour, name and branch, and the connection pill only when the core is not open", () => {
    const head = (extra: Partial<SessionPanelProps>) => {
      const mounted = mountPanel(extra);
      const root = mounted.screen.find((host) => hasClass(host, 'spanel-head'))!;
      const pill = within(root, 'pb-conn')[0];
      return {
        ...mounted,
        root,
        tag: within(root, 'spanel-tag').map((host) => [hasClass(host, 'tag-dot'), host.props['data-tag']]),
        name: within(root, 'spanel-name').map((host) => [textOf(host), host.props.title]),
        branch: within(root, 'spanel-branch').map(textOf),
        pill: pill ? [pill.props.role, textOf(pill).trim()] : null,
      };
    };

    const plain = head({ project: { ...PROJECT, color: 'violet' }, name: 'IDE', branch: 'feat/layout' });
    expect([plain.tag, plain.name, plain.branch, plain.pill]).toEqual([[[true, 'violet']], [['IDE', '/code/ide']], ['feat/layout'], null]);

    const bare = head({ branch: null });
    expect([bare.tag, bare.branch]).toEqual([[], []]);

    const pills = (['closed', 'connecting', 'open'] as ConnectionStatus[]).map((connection) => head({ connection }).pill);
    expect(pills).toEqual([['status', 'Core not reachable · reconnecting'], ['status', 'Connecting…'], null]);

    const collapse = descendants(plain.root).find((host) => host.props['aria-label'] === 'Hide sessions')!;
    expect(isTrue(collapse.props['aria-expanded'])).toBe(true);
    plain.screen.fire(collapse, 'onClick');
    expect([plain.onToggleCollapsed.mock.calls.length, plain.screen.all((host) => host.props['aria-label'] === 'Show sessions').length]).toEqual([1, 0]);
  });

  it('collapsed, it is a rail with an expand button, a new session button and one dot per session that opens it', () => {
    const expanded = mountPanel();
    const root = (screen: ReturnType<typeof mountPanel>['screen']) => screen.find((host) => host.tag === 'aside')!;
    expect([root(expanded.screen).props['aria-label'], classesOf(root(expanded.screen)).includes('is-collapsed')]).toEqual(['Sessions', false]);

    const { screen, onOpen, onNewSession, onToggleCollapsed, rows } = mountPanel({ collapsed: true, openId: 'p1' });
    const rail = root(screen);
    const button = (label: string) => descendants(rail).find((host) => host.tag === 'button' && host.props['aria-label'] === label)!;
    const dots = within(rail, 'spanel-dot');

    expect([rail.props['aria-label'], hasClass(rail, 'spanel'), hasClass(rail, 'is-collapsed')]).toEqual(['Sessions', true, true]);
    expect([isTrue(button('Show sessions').props['aria-expanded']), descendants(rail).some((host) => host.props['aria-label'] === 'Hide sessions'), rows().length]).toEqual([false, false, 0]);
    // The rail is the only place that shows which session is open, and the state is part of a dot's name: the title, then the state when it has one.
    const dotCurrent = (host: Host) => (host.props['aria-current'] === undefined ? null : String(host.props['aria-current']));
    expect(dots.map((host) => [host.tag, idOf(host), host.props['aria-label'], STATUSES.find((status) => hasClass(within(host, 'bdot')[0]!, status)), dotCurrent(host)])).toEqual([
      ['button', 't1', 'Session t1', 'idle', null], ['button', 't2', 'Session t2, Needs you', 'needs-you', null], ['button', 't3', 'Session t3, Unread', 'unread', null],
      ['button', 'p1', 'Session p1, Working', 'working', 'true'], ['button', 'd1', 'Session d1, Stopped', 'stopped', null], ['button', 'd2', 'Session d2, Working', 'working', null],
    ]);

    screen.fire(button('Show sessions'), 'onClick');
    screen.fire(button('New session'), 'onClick');
    screen.fire(dots[3]!, 'onClick');
    expect([onToggleCollapsed.mock.calls.length, onNewSession.mock.calls, onOpen.mock.calls]).toEqual([1, [['col-todo']], [['p1']]]);
  });

  it('the collapsed rail has the project views as buttons between New session and the dots', () => {
    const views: ProjectViewMode[] = ['board', 'overview', 'c4'];
    const unavailable = (entry: ProjectViewMode) => entry === 'overview';
    const rail = (extra: Partial<SessionPanelProps> = {}) => {
      const mounted = mountPanel({ collapsed: true, views, unavailable, ...extra });
      const aside = mounted.screen.find((host) => host.tag === 'aside')!;
      const buttons = descendants(aside).filter((host) => host.tag === 'button');
      const view = (label: string) => buttons.find((host) => host.props['aria-label'] === label)!;
      const current = ['Board', 'Overview', 'C4'].map((label) => (view(label).props['aria-current'] === undefined ? null : String(view(label).props['aria-current'])));
      return { ...mounted, aside, view, current, labels: buttons.map((host) => String(host.props['aria-label'])) };
    };

    const idle = rail();
    expect(idle.labels.slice(0, 5)).toEqual(['Show sessions', 'New session', 'Board', 'Overview', 'C4']);
    expect([idle.labels.length - 5, within(idle.aside, 'spanel-dot').length]).toEqual([6, 6]);
    expect(idle.current).toEqual(['page', null, null]);

    // Overview with the background AI off says how to get it, and does not open.
    const tip = (host: Host) => host.props.title ?? host.props['data-tip'];
    expect(['Board', 'Overview', 'C4'].map((label) => [isTrue(idle.view(label).props['aria-disabled']), idle.view('Overview') === idle.view(label) ? tip(idle.view(label)) : null])).toEqual([
      [false, null], [true, 'Turn on background AI in Settings to see the overview'], [false, null],
    ]);
    idle.screen.fire(idle.view('Overview'), 'onClick');
    expect(idle.onView).not.toHaveBeenCalled();
    idle.screen.fire(idle.view('C4'), 'onClick');
    idle.screen.fire(idle.view('Board'), 'onClick');
    expect(idle.onView.mock.calls).toEqual([['c4'], ['board']]);

    // The view that is shown is the current one; with a session open none is, as in the list.
    expect([rail({ view: 'c4' }).current, rail({ openId: 'p1' }).current]).toEqual([[null, null, 'page'], [null, null, null]]);
  });
});
