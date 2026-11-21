import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardClientMessage, CardStatus, CardView, EngineAccountsView } from '@ide/protocol';
import { SessionView } from '../src/board/SessionView';
import type { TerminalHub, TerminalTab } from '../src/terminal/terminal-hub';
import { card } from './board-fixtures';
import { mountTree, textOf } from './fake-tree';

// No DOM here, so the view's host elements are read and driven directly. Contract the view keeps for that: only hooks from 'react', no portal;
// Resume and Start again are <button> elements whose text is exactly that. Refs are filled after a component's first effects run,
// so the terminal attaches to its host from the first change of its tab on; the hub is a fake that only records what it is asked.
// A coloured card's dot is an element with class tag-dot and data-tag, placed in the header before the title text (span.bsess-title-text).
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const noop = () => undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', {
    addEventListener: noop, removeEventListener: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('document', { addEventListener: noop, removeEventListener: noop, activeElement: null });
  vi.stubGlobal('ResizeObserver', class { observe = noop; unobserve = noop; disconnect = noop; });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

interface Extras {
  tab?: TerminalTab | null;
  error?: { requestId: string | null; message: string } | null;
  accounts?: EngineAccountsView[];
  permissionLabel?: string;
  projectName?: string;
  /** What `send` answers: false is a core that is not connected. */
  sent?: boolean;
  /** What the hub's attach answers: false is a hub that has no terminal for the card yet. */
  attachable?: boolean;
}

function mountView(initial: CardView, initiallyVisible = true, extras: Extras = {}) {
  const state = { card: initial, visible: initiallyVisible, ...extras };
  const hub = { attach: vi.fn((_id: string, _host: unknown) => state.attachable !== false), fit: vi.fn(), focus: vi.fn() };
  const send = vi.fn<(message: BoardClientMessage) => boolean>(() => state.sent !== false);
  const onBack = vi.fn();
  // Answers the id of the request it sent, or null when nothing went out (no connection, or a restart of the card already under way).
  const onRestart = vi.fn<(cardId: string, size?: { cols: number; rows: number }) => string | null>(() => 'restart-1');
  // The screen is rendered from `state`, which the tests change before reading the tree again, as a parent passing new props does.
  function Harness() {
    return (
      <SessionView
        card={state.card} hub={hub as unknown as TerminalHub} visible={state.visible} send={send} onBack={onBack} onRestart={onRestart} permissionLabel={state.permissionLabel ?? ''}
        tab={state.tab} error={state.error} accounts={state.accounts} projectName={state.projectName}
      />
    );
  }
  const screen = mountTree(<Harness />);
  const update = (next: Partial<typeof state>) => {
    Object.assign(state, next);
    void screen.tree;
  };
  const buttons = () => screen.all((host) => host.tag === 'button');
  const button = (label: string) => buttons().find((host) => textOf(host).trim() === label);
  const seen = () => send.mock.calls.map(([message]) => message).filter((message) => message.type === 'board.card.seen');
  const resumes = () => send.mock.calls.map(([message]) => message).flatMap((message) => (message.type === 'board.session.resume' ? [message] : []));
  return { screen, hub, send, onRestart, update, button, seen, resumes };
}

describe('SessionView', () => {
  it('offers Resume only for a card the core can resume: one with a session id, unless the core says otherwise', () => {
    const offered = (view: CardView) => {
      const mounted = mountView(view, false);
      const why = mounted.screen.all((host) => host.props.className === 'bsess-stopped-why').map(textOf).join('');
      const result = [mounted.button('Resume') !== undefined, mounted.button('Start again') !== undefined, why.startsWith('Resume')];
      mounted.screen.unmount();
      return result;
    };

    expect([
      offered(card('d1', 'stopped', { engineSessionId: 'sess-1' })),
      offered(card('d1', 'stopped', { engineSessionId: null })),
      offered(card('d2', 'working', { engineSessionId: 'sess-2' })),
      offered(card('d1', 'stopped', { engineSessionId: 'sess-1', resumable: false })),
      offered(card('d1', 'stopped', { engineSessionId: 'sess-1', resumable: true })),
    ]).toEqual([[true, false, true], [false, true, false], [false, false, false], [false, true, false], [true, false, true]]);

    const { screen, send, button } = mountView(card('d1', 'stopped', { engineSessionId: 'sess-1' }), false);
    screen.fire(button('Resume')!, 'onClick');
    expect(send.mock.calls.map(([message]) => message)).toEqual([
      { type: 'board.session.resume', requestId: expect.any(String), cardId: 'd1', cols: expect.any(Number), rows: expect.any(Number) },
    ]);
  });

  it('sends seen when shown', () => {
    const unread = card('t3', 'unread');
    const message = { type: 'board.card.seen', cardId: 't3' };
    const { send, update, seen } = mountView(unread, false);

    // Hidden: neither opening nor a turn that ends in the meantime counts as seen.
    update({ card: { ...unread, status: 'working' } });
    update({ card: unread });
    expect(seen()).toEqual([]);

    update({ visible: true });
    expect(seen()).toEqual([message]);

    // A render with nothing new sends nothing; a turn that ends while the view is shown is seen again.
    send.mockClear();
    update({});
    expect(seen()).toEqual([]);
    update({ card: { ...unread, status: 'working' } });
    send.mockClear();
    update({ card: unread });
    expect(seen()).toEqual([message]);
  });

  it('start again restarts the same card', () => {
    // A stopped card the core cannot resume, and a failed one: both get the bar, and Start again asks the core to start a new CLI in the same card.
    for (const view of [card('d1', 'stopped', { engineSessionId: null }), card('f1', 'failed', { engineSessionId: null, engine: 'codex', failure: 'Error: not signed in' })]) {
      const { screen, send, button } = mountView(view, false);
      expect([view.id, button('Start again') !== undefined, Boolean(button('Start again')?.props.disabled)]).toEqual([view.id, true, false]);
      screen.fire(button('Start again')!, 'onClick');
      expect(send.mock.calls.map(([message]) => message)).toEqual([
        { type: 'board.session.restart', requestId: expect.any(String), cardId: view.id, cols: expect.any(Number), rows: expect.any(Number) },
      ]);
    }
  });

  it('offers Start again beside Resume on a failed card that can resume', () => {
    const failed = card('f1', 'failed', { engineSessionId: 'sess-1', failure: 'Error: Session not found' });
    const primary = (host: { props: Record<string, unknown> } | undefined) => String(host?.props.className ?? '').split(' ').includes('bsess-primary');
    const { button } = mountView(failed, false);
    expect([button('Resume') !== undefined, button('Start again') !== undefined, primary(button('Resume')), primary(button('Start again'))]).toEqual([true, true, true, false]);

    const sentBy = (label: string) => {
      const mounted = mountView(failed, false);
      mounted.screen.fire(mounted.button(label)!, 'onClick');
      return mounted.send.mock.calls.map(([message]) => message);
    };
    expect([sentBy('Start again'), sentBy('Resume')]).toEqual([
      [{ type: 'board.session.restart', requestId: expect.any(String), cardId: 'f1', cols: expect.any(Number), rows: expect.any(Number) }],
      [{ type: 'board.session.resume', requestId: expect.any(String), cardId: 'f1', cols: expect.any(Number), rows: expect.any(Number) }],
    ]);
  });

  it('opens the card menu from the header title: stop, rename, and delete after a confirm', () => {
    const { screen, send, button } = mountView(card('p1', 'working'), false);
    const trigger = () => screen.find((host) => host.props['aria-haspopup'] === 'menu')!;
    const items = () => screen.all((host) => host.props.role === 'menuitem');
    const item = (label: string) => items().find((host) => host.children.filter((child) => typeof child === 'string' || child.tag !== 'kbd').map(textOf).join('') === label)!;
    const sent = () => send.mock.calls.map(([message]) => message);

    screen.fire(trigger(), 'onClick');
    expect(items().map((host) => textOf(host).replace(/(F2|⌫)$/, ''))).toEqual(['Rename', 'Restart', 'Stop', 'Delete']);
    screen.fire(item('Stop'), 'onClick');
    expect([sent(), items()]).toEqual([[{ type: 'board.session.stop', cardId: 'p1' }], []]);

    screen.fire(trigger(), 'onClick');
    screen.fire(item('Rename'), 'onClick');
    const input = screen.find((host) => host.tag === 'input')!;
    screen.type(input, 'Fix login');
    screen.fire(input, 'onKeyDown', { key: 'Enter' });
    expect([sent().at(-1), screen.find((host) => host.tag === 'input')]).toEqual([{ type: 'board.card.rename', cardId: 'p1', title: 'Fix login' }, undefined]);

    screen.fire(trigger(), 'onClick');
    screen.fire(item('Delete'), 'onClick');
    expect(screen.find((host) => host.props.role === 'dialog')).toBeDefined();
    expect(sent()).toHaveLength(2);
    screen.fire(button('Delete')!, 'onClick');
    expect([sent().at(-1), screen.find((host) => host.props.role === 'dialog')]).toEqual([{ type: 'board.card.delete', cardId: 'p1' }, undefined]);
  });

  it("Restart in the title menu of a running session asks onRestart with the terminal's size and gives the terminal the focus when it is back; a stopped session's menu has no Restart", () => {
    const tab = (generation: number): TerminalTab => ({ id: 'p1', kind: 'board', title: 'claude', exited: false, generation });
    const running = card('p1', 'working', { engineSessionId: 'sess-1' });
    const stopped = card('p1', 'stopped', { engineSessionId: 'sess-1' });
    const openMenu = (screen: ReturnType<typeof mountView>['screen']) => {
      screen.fire(screen.find((host) => host.props['aria-haspopup'] === 'menu')!, 'onClick');
      const items = () => screen.all((host) => host.props.role === 'menuitem');
      return { items, labels: () => items().map((host) => textOf(host).replace(/(F2|⌫)$/, '')) };
    };

    // The core may show the card stopped between the old process and the new one, or not at all; the view is right either way.
    for (const throughStopped of [false, true]) {
      const { screen, hub, send, onRestart, update, button, resumes } = mountView(running, true, { tab: tab(1) });
      vi.runOnlyPendingTimers();
      // The fake tree attaches the first terminal on its second render, not at the mount: the first open is behind it before the restart.
      update({ tab: tab(1) });
      vi.runOnlyPendingTimers();
      hub.focus.mockClear();
      const { items, labels } = openMenu(screen);

      expect([throughStopped, labels()]).toEqual([throughStopped, ['Rename', 'Restart', 'Stop', 'Delete']]);
      screen.fire(items().find((host) => textOf(host) === 'Restart')!, 'onClick');
      expect([throughStopped, onRestart.mock.calls, items()]).toEqual([throughStopped, [['p1', { cols: expect.any(Number), rows: expect.any(Number) }]], []]);
      expect(send.mock.calls.filter(([message]) => message.type.startsWith('board.session'))).toEqual([]);

      // The old terminal is still on screen: the focus waits for the new one.
      vi.runOnlyPendingTimers();
      expect([throughStopped, hub.focus.mock.calls]).toEqual([throughStopped, []]);
      if (throughStopped) {
        // The hub has nothing to attach while the old terminal is closed: attach is false for a host it already holds.
        hub.attach.mockReturnValueOnce(false);
        update({ tab: null });
        update({ card: stopped });
        update({ tab: tab(2) });
        vi.runOnlyPendingTimers();
        expect([throughStopped, hub.focus.mock.calls, resumes()]).toEqual([throughStopped, [], []]);
        update({ card: running });
      } else {
        update({ tab: tab(2) });
      }
      vi.runOnlyPendingTimers();
      expect([throughStopped, hub.focus.mock.calls.map(([id]) => id).includes('p1'), resumes()]).toEqual([throughStopped, true, []]);

      // Nothing is left waiting for the restart: when the session stops later, Resume goes out at once.
      update({ card: stopped });
      screen.fire(button('Resume')!, 'onClick');
      expect([throughStopped, resumes().length]).toEqual([throughStopped, 1]);
    }

    for (const view of [stopped, card('p1', 'failed', { engineSessionId: null, failure: 'Error: boom' })]) {
      expect([view.status, openMenu(mountView(view, false).screen).labels()]).toEqual([view.status, ['Rename', 'Delete']]);
    }
  });

  const restartTab = (generation: number): TerminalTab => ({ id: 'p1', kind: 'board', title: 'claude', exited: false, generation });
  const chooseRestart = (screen: ReturnType<typeof mountView>['screen']) => {
    screen.fire(screen.find((host) => host.props['aria-haspopup'] === 'menu')!, 'onClick');
    const item = screen.all((host) => host.props.role === 'menuitem').find((host) => textOf(host) === 'Restart');
    expect(item, 'the menu of a running session offers Restart').toBeDefined();
    screen.fire(item!, 'onClick');
  };
  const live = (screen: ReturnType<typeof mountView>['screen']) => textOf(screen.find((host) => String(host.props.className ?? '').split(' ').includes('bsess-live'))!);

  it('Restart from the title menu announces Restarting…', () => {
    const { screen, update, onRestart } = mountView(card('p1', 'working', { engineSessionId: 'sess-1' }), true, { tab: restartTab(1) });
    vi.runOnlyPendingTimers();
    expect(live(screen)).not.toContain('Restarting');

    chooseRestart(screen);
    expect(live(screen)).toContain('Restarting…');
    // The new terminal is the answer the owner can see.
    update({ tab: restartTab(2) });
    expect(live(screen)).not.toContain('Restarting');

    // A restart that did not go out (no connection, or one under way already) is not announced.
    onRestart.mockReturnValueOnce(null);
    chooseRestart(screen);
    expect(live(screen)).not.toContain('Restarting');
  });

  it("after a restart from the panel the open session's terminal does not take the focus away from the row (only a restart from its own menu, or its first open, focuses it)", () => {
    const { hub, update } = mountView(card('p1', 'working', { engineSessionId: 'sess-1' }), true, { attachable: false });
    vi.runOnlyPendingTimers();
    hub.focus.mockClear();

    // Its first open: the terminal takes the focus when it arrives.
    update({ attachable: true, tab: restartTab(1) });
    vi.runOnlyPendingTimers();
    expect(hub.focus.mock.calls.map(([id]) => id)).toEqual(['p1']);

    // The panel or the board restarts the open card: its new terminal attaches while the owner is on a row.
    hub.focus.mockClear();
    update({ tab: restartTab(2) });
    vi.runOnlyPendingTimers();
    expect(hub.focus.mock.calls).toEqual([]);
  });

  it('a refused restart gives the focus back to the title button', () => {
    const { screen, hub, update, onRestart } = mountView(card('p1', 'working', { engineSessionId: 'sess-1' }), true, { tab: restartTab(1) });
    vi.runOnlyPendingTimers();
    // The fake tree gets its host only once it is read, so the first open attaches on this render, not at the mount (as React would have it).
    update({ tab: restartTab(1) });
    vi.runOnlyPendingTimers();
    const title = () => screen.find((host) => host.props['aria-haspopup'] === 'menu')!;
    const titleFocus = () => {
      expect(title().props.ref, 'the title button keeps its node in a ref').toBeDefined();
      return (title().props.ref as { current: { focus: { mock: { calls: unknown[] } } } }).current.focus.mock.calls.length;
    };
    const before = titleFocus();

    chooseRestart(screen);
    expect(onRestart).toHaveBeenCalledTimes(1);
    update({ error: { requestId: 'someone-else', message: 'Another failure' } });
    expect([titleFocus(), live(screen)]).toEqual([before, expect.stringContaining('Restarting…')]);
    update({ error: { requestId: 'restart-1', message: 'That card no longer exists.' } });
    expect([titleFocus(), live(screen)]).toEqual([before + 1, expect.not.stringContaining('Restarting')]);

    // A restart that did not go out leaves nothing waiting for a terminal: the next one that attaches, by itself, does not take the focus.
    onRestart.mockReturnValueOnce(null);
    chooseRestart(screen);
    hub.focus.mockClear();
    update({ tab: restartTab(2) });
    vi.runOnlyPendingTimers();
    expect(hub.focus.mock.calls).toEqual([]);
  });

  it('the account menu asks first while working', () => {
    const accounts: EngineAccountsView[] = [
      { engine: 'claude', activeId: null, accounts: [{ id: 'a1', email: 'ann@x.test', createdAt: 1 }, { id: 'a2', email: 'bob@x.test', createdAt: 2 }] },
      { engine: 'codex', activeId: null, accounts: [{ id: 'c1', email: 'cat@x.test', createdAt: 3 }] },
    ];
    const view = (status: CardStatus) => card('w1', status, { engine: 'claude', accountId: null, engineSessionId: 'sess-1' });
    const open = (status: CardStatus) => {
      const mounted = mountView(view(status), false, { accounts });
      const { screen, send } = mounted;
      const trigger = () => screen.all((host) => host.props['aria-haspopup'] === 'menu').find((host) => !textOf(host).includes(view(status).title))!;
      const items = () => screen.all((host) => String(host.props.role).startsWith('menuitem'));
      const dialog = () => screen.find((host) => host.props.role === 'dialog');
      const switches = () => send.mock.calls.map(([message]) => message).filter((message) => message.type === 'board.session.switch-account');
      const pick = (label: string) => {
        screen.fire(trigger(), 'onClick');
        screen.fire(items().find((host) => textOf(host).includes(label))!, 'onClick');
      };
      return { ...mounted, trigger, items, dialog, switches, pick };
    };

    const working = open('working');
    expect(working.trigger(), 'the header has an account menu button').toBeDefined();
    expect(textOf(working.trigger())).toContain('System');
    working.screen.fire(working.trigger(), 'onClick');
    // This engine's accounts only, System first, the current one checked.
    expect(working.items().map((host, index) => textOf(host).includes(['System', 'ann@x.test', 'bob@x.test'][index] ?? '?'))).toEqual([true, true, true]);
    expect(working.items().map((host) => String(host.props['aria-checked']))).toEqual(['true', 'false', 'false']);

    working.screen.fire(working.items().find((host) => textOf(host).includes('ann@x.test'))!, 'onClick');
    expect([working.switches(), textOf(working.dialog()!).includes('Switch "Session w1" to ann@x.test?'), textOf(working.dialog()!).includes('It is working now and will restart.')]).toEqual([[], true, true]);
    working.screen.fire(working.button('Cancel')!, 'onClick');
    expect([working.switches(), working.dialog()]).toEqual([[], undefined]);

    working.pick('ann@x.test');
    working.screen.fire(working.button('Switch')!, 'onClick');
    expect(working.switches()).toEqual([
      { type: 'board.session.switch-account', requestId: expect.any(String), cardId: 'w1', accountId: 'a1', cols: expect.any(Number), rows: expect.any(Number) },
    ]);
    // The label keeps its text, so its width: a spinner joins the current name and the button is busy.
    expect([working.dialog(), textOf(working.trigger()).trim(), working.trigger().props['aria-busy']]).toEqual([undefined, 'System', true]);

    // Waiting for you asks too, in its own words; a card at rest switches at once.
    const asked = (status: CardStatus) => {
      const mounted = open(status);
      mounted.pick('bob@x.test');
      const dialog = mounted.dialog();
      const body = dialog ? textOf(dialog) : '';
      return [dialog !== undefined, mounted.switches().length, body.includes('It is working now and will restart.'), body.includes('It is waiting for your answer and will restart.')];
    };
    expect([asked('working'), asked('needs-you'), asked('idle')]).toEqual([[true, 0, true, false], [true, 0, false, true], [false, 1, false, false]]);
  });

  it('the account menu of a card with no conversation yet offers every account and switches at once', () => {
    const accounts: EngineAccountsView[] = [
      { engine: 'claude', activeId: null, accounts: [{ id: 'a1', email: 'ann@x.test', createdAt: 1 }, { id: 'a2', email: 'bob@x.test', createdAt: 2 }] },
      { engine: 'codex', activeId: null, accounts: [{ id: 'c1', email: 'cat@x.test', createdAt: 3 }] },
    ];
    const open = (view: CardView, picked: string) => {
      const { screen, send } = mountView(view, false, { accounts });
      const trigger = screen.all((host) => host.props['aria-haspopup'] === 'menu').find((host) => !textOf(host).includes(view.title))!;
      screen.fire(trigger, 'onClick');
      const items = screen.all((host) => String(host.props.role).startsWith('menuitem'));
      const offered = items.map((host) => [textOf(host).trim(), Boolean(host.props.disabled)]);
      const captions = screen.all((host) => String(host.props.className ?? '').split(' ').includes('bmenu-caption')).map(textOf).join(' ').toLowerCase();
      screen.fire(items.find((host) => textOf(host).includes(picked))!, 'onClick');
      const sent = send.mock.calls.map(([message]) => message).filter((message) => message.type === 'board.session.switch-account');
      screen.unmount();
      return { offered, explained: /nothing to carry|send one prompt/.test(captions), sent };
    };
    const switched = (cardId: string, accountId: string) => ({ type: 'board.session.switch-account', requestId: expect.any(String), cardId, accountId, cols: expect.any(Number), rows: expect.any(Number) });

    // claude holds a session id from its start but no transcript until the first prompt; codex has no id yet.
    const claude = open(card('n1', 'idle', { engine: 'claude', accountId: null, engineSessionId: 'sess-1', resumable: false }), 'bob@x.test');
    const codex = open(card('n2', 'idle', { engine: 'codex', accountId: null, engineSessionId: null }), 'cat@x.test');

    expect([claude.offered, claude.explained, claude.sent]).toEqual([[['System', false], ['ann@x.test', false], ['bob@x.test', false]], false, [switched('n1', 'a2')]]);
    expect([codex.offered, codex.explained, codex.sent]).toEqual([[['System', false], ['cat@x.test', false]], false, [switched('n2', 'c1')]]);
  });

  it('stops the Resume spinner on the error that answers it, or when nothing answers', () => {
    const { screen, update, button, resumes } = mountView(card('d1', 'stopped', { engineSessionId: 'sess-1' }), false);
    const busy = () => button('Resume')!.props['aria-busy'] === true;
    const alert = () => screen.find((host) => host.props.role === 'alert');

    screen.fire(button('Resume')!, 'onClick');
    screen.fire(button('Resume')!, 'onClick');
    expect([resumes().length, busy()]).toEqual([1, true]);

    update({ error: { requestId: 'someone-else', message: 'Another failure' } });
    expect([busy(), alert()]).toEqual([true, undefined]);
    update({ error: { requestId: resumes()[0]!.requestId, message: 'Could not resume' } });
    expect([busy(), alert() && textOf(alert()!)]).toEqual([false, 'Could not resume']);

    // Asked again, a core that never answers frees the button after a while.
    screen.fire(button('Resume')!, 'onClick');
    expect([resumes().length, busy()]).toEqual([2, true]);
    vi.advanceTimersByTime(10_000);
    expect(busy()).toBe(false);
  });

  it('focuses the terminal after resume, whichever of the new tab and the new status arrives first', () => {
    const tab = (generation: number): TerminalTab => ({ id: 'd1', kind: 'board', title: 'claude', exited: false, generation });
    for (const order of ['tab first', 'status first']) {
      // A failed card keeps its Resume bar on open; a stopped one that can resume would be resumed by itself.
      const { screen, hub, update, button } = mountView(card('d1', 'failed', { engineSessionId: 'sess-1', failure: 'Error: Session not found' }), true);
      // The focus the view takes when it opens settles on the Resume button before anything below runs.
      vi.runOnlyPendingTimers();

      // A terminal that comes back by itself (a reconnect) on a stopped card does not take the focus from Resume.
      update({ tab: tab(1) });
      screen.fire(button('Resume')!, 'onClick');
      expect([order, hub.focus.mock.calls]).toEqual([order, []]);

      const resumed = { card: card('d1', 'working', { engineSessionId: 'sess-1' }) };
      if (order === 'tab first') {
        update({ tab: tab(2) });
        update(resumed);
      } else {
        update(resumed);
        update({ tab: tab(2) });
      }
      vi.runOnlyPendingTimers();
      expect([order, hub.focus.mock.calls.map(([id]) => id).includes('d1')]).toEqual([order, true]);
    }
  });

  // The view measures its terminal host a moment after it opens, and the automatic request goes out then. A second is long enough for that and
  // far short of the 10 s after which a core that never answers frees the button.
  const settle = () => vi.advanceTimersByTime(1_000);
  const busy = (host: { props: Record<string, unknown> } | undefined) => host?.props['aria-busy'] === true;
  const asked = (cardId: string) => ({ requestId: expect.any(String), cardId, cols: expect.any(Number), rows: expect.any(Number) });

  it("opening a stopped session that can resume sends the resume by itself, with the terminal's size", () => {
    const { send, button } = mountView(card('d1', 'stopped', { engineSessionId: 'sess-1' }), true);
    settle();

    expect(send.mock.calls.map(([message]) => message)).toEqual([{ type: 'board.session.resume', ...asked('d1') }]);
    expect(busy(button('Resume'))).toBe(true);
  });

  it('a stopped shell card keeps its bar and its output when opened', () => {
    // A new shell would wipe the screen of the one that exited: a build log, the error that ended it.
    const { screen, send, update, button } = mountView(card('s1', 'stopped', { engine: 'shell', engineSessionId: null }), true);
    settle();
    update({ visible: false });
    update({ visible: true });
    settle();

    expect(send.mock.calls).toEqual([]);
    expect([button('Start again') !== undefined, busy(button('Start again')), screen.all((host) => String(host.props.className ?? '').split(' ').includes('bsess-host')).length]).toEqual([true, false, 1]);
  });

  it('a failed card and a stopped agent that cannot resume send nothing on open and keep their bar', () => {
    const failed = mountView(card('f1', 'failed', { engineSessionId: 'sess-1', failure: 'Error: Session not found' }), true);
    const orphan = mountView(card('d2', 'stopped', { engineSessionId: null }), true);
    settle();

    expect([failed.send.mock.calls, orphan.send.mock.calls]).toEqual([[], []]);
    expect([failed.button('Resume') !== undefined, orphan.button('Start again') !== undefined, busy(failed.button('Resume')), busy(orphan.button('Start again'))])
      .toEqual([true, true, false, false]);
  });

  it('a session that stops while it is shown is not resumed', () => {
    const live = card('d1', 'working', { engineSessionId: 'sess-1' });
    const { send, update, button } = mountView(live, true);
    settle();

    update({ card: { ...live, status: 'stopped' } });
    vi.advanceTimersByTime(15_000);
    expect(send.mock.calls).toEqual([]);
    expect([button('Resume') !== undefined, busy(button('Resume'))]).toEqual([true, false]);
  });

  it('a session seen stopping while shown is not resumed when its project is shown again', () => {
    const live = card('d1', 'working', { engineSessionId: 'sess-1' });
    const stopped: CardView = { ...live, status: 'stopped' };
    const { update, resumes } = mountView(live, true);
    settle();

    // The owner watches it stop (the Stop button, the CLI exiting, the core restarting), goes to another project and comes back.
    update({ card: stopped });
    update({ visible: false });
    update({ visible: true });
    settle();
    expect(resumes()).toEqual([]);

    // Running again clears that; stopping while its project is out of sight is resumed on return.
    update({ card: live });
    update({ visible: false });
    update({ card: stopped });
    update({ visible: true });
    settle();
    expect(resumes()).toHaveLength(1);
  });

  it('the auto resume waits a short dwell and leaving before it sends nothing', () => {
    const stopped = (id: string) => card(id, 'stopped', { engineSessionId: `sess-${id}` });
    const waited = mountView(stopped('d1'), true);
    vi.advanceTimersByTime(249);
    expect(waited.resumes()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(waited.resumes()).toHaveLength(1);

    // Passing by a row, or going to another project, is not opening it.
    const hidden = mountView(stopped('d2'), true);
    vi.advanceTimersByTime(100);
    hidden.update({ visible: false });
    const closed = mountView(stopped('d3'), true);
    vi.advanceTimersByTime(100);
    closed.screen.unmount();
    vi.advanceTimersByTime(1_000);
    expect([hidden.resumes(), closed.resumes()]).toEqual([[], []]);
  });

  it('a resume that could not be sent does not show the bar as busy', () => {
    const { screen, update, button, resumes } = mountView(card('d1', 'stopped', { engineSessionId: 'sess-1' }), true, { sent: false });
    settle();
    expect([resumes().length, busy(button('Resume'))]).toEqual([1, false]);

    // The owner's own click while the core is away is the same, and once it is back the bar is busy again.
    screen.fire(button('Resume')!, 'onClick');
    expect([resumes().length, busy(button('Resume'))]).toEqual([2, false]);
    update({ sent: true });
    screen.fire(button('Resume')!, 'onClick');
    expect([resumes().length, busy(button('Resume'))]).toEqual([3, true]);
  });

  it('a project that is not shown resumes its stopped session when it is shown, once', () => {
    const { update, resumes } = mountView(card('d1', 'stopped', { engineSessionId: 'sess-1' }), false);
    settle();
    expect(resumes()).toEqual([]);

    update({ visible: true });
    settle();
    expect(resumes()).toHaveLength(1);

    // The core stays silent: the button frees itself after a while, and neither that nor a render with nothing new asks again.
    vi.advanceTimersByTime(15_000);
    update({});
    settle();
    expect(resumes()).toHaveLength(1);

    // Another project and back is another opening.
    update({ visible: false });
    update({ visible: true });
    settle();
    expect(resumes()).toHaveLength(2);
  });

  it('a card that stopped while its project was hidden is resumed when the project is shown', () => {
    const live = card('d1', 'working', { engineSessionId: 'sess-1' });
    const { update, resumes } = mountView(live, false);

    update({ card: { ...live, status: 'stopped' } });
    settle();
    expect(resumes()).toEqual([]);
    update({ visible: true });
    settle();
    expect(resumes()).toHaveLength(1);
  });

  it('a refused resume is not retried and leaves the bar with the failure', () => {
    const { screen, update, button, resumes } = mountView(card('d1', 'stopped', { engineSessionId: 'sess-1' }), true);
    const alert = () => screen.find((host) => host.props.role === 'alert');
    settle();
    expect(resumes()).toHaveLength(1);

    update({ error: { requestId: resumes()[0]!.requestId, message: 'Could not resume' } });
    vi.advanceTimersByTime(15_000);
    update({});
    expect([resumes().length, busy(button('Resume')), alert() && textOf(alert()!)]).toEqual([1, false, 'Could not resume']);

    // The button still works.
    screen.fire(button('Resume')!, 'onClick');
    expect(resumes()).toHaveLength(2);
  });

  it('keeps the last screen dimmed when stopped', () => {
    const screens = (view: CardView) => {
      const mounted = mountView(view, false);
      const classes = (name: string) => mounted.screen.all((host) => String(host.props.className ?? '').split(' ').includes(name)).map((host) => String(host.props.className).split(' '));
      const result = [classes('bsess-host').length, classes('bsess-screen').map((names) => names.includes('is-stopped'))];
      mounted.screen.unmount();
      return result;
    };

    expect([
      screens(card('d1', 'stopped', { engineSessionId: 'sess-1' })), screens(card('f1', 'failed', { engine: 'codex', failure: 'Error: not signed in' })), screens(card('p1', 'working')),
    ]).toEqual([[1, [true]], [1, [true]], [1, [false]]]);
  });

  it('reserves header slots for context and branch, so their arrival moves nothing', () => {
    const bare = card('k1', 'working', { engine: 'claude' });
    const full: CardView = { ...bare, workdir: { path: '/work/tree', branch: 'feat/x' }, control: { ...bare.control, context: { used: 50_000, window: 200_000 } } };
    const { screen, update } = mountView(bare);
    const slots = () => screen.find((host) => String(host.props.className ?? '').split(' ').includes('bsess-slot-context'))!.parent!.children.length;

    const before = slots();
    update({ card: full });
    expect([before > 1, slots()]).toEqual([true, before]);
  });

  it('shows the raw context numbers in the tooltip: tokens in k to one decimal, the window as 200k or 1M', () => {
    const bare = card('k1', 'working', { engine: 'claude' });
    const context = (used: number, window: number) => {
      const mounted = mountView({ ...bare, control: { ...bare.control, context: { used, window } } });
      const shown = mounted.screen.find((host) => String(host.props.className ?? '').split(' ').includes('bctx'))!;
      const result = [shown.props.title, textOf(shown)];
      mounted.screen.unmount();
      return result;
    };

    expect([context(114_600, 1_000_000), context(131_400, 200_000)]).toEqual([['114.6k of 1M tokens', '11% context'], ['131.4k of 200k tokens', '66% context']]);
  });

  it('shows the raw tokens in the same header slot when the window is not known: no bar, no percent, the model id in the tooltip', () => {
    const bare = card('k1', 'working', { engine: 'claude' });
    const mounted = mountView({ ...bare, control: { ...bare.control, context: { used: 114_600, window: null, model: 'claude-opus-5-6' } } });
    const shown = mounted.screen.find((host) => String(host.props.className ?? '').split(' ').includes('bctx'));

    expect(shown).toBeDefined();
    expect([textOf(shown!), shown!.props.title, String(shown!.parent!.props.className).split(' ').includes('bsess-slot-context')]).toEqual(['114.6k tokens', 'claude-opus-5-6 · window unknown', true]);
    expect(mounted.screen.all((host) => String(host.props.className ?? '').split(' ').includes('bctx-bar'))).toEqual([]);
  });

  it('shows the permission label in the header only when there is one, with no empty slot otherwise', () => {
    const header = (permissionLabel: string) => {
      const mounted = mountView(card('k1', 'working', { engine: 'claude' }), true, { permissionLabel });
      const labels = mounted.screen.all((host) => String(host.props.className ?? '').split(' ').includes('bsess-permission'));
      const parent = mounted.screen.find((host) => String(host.props.className ?? '').split(' ').includes('bsess-slot-context'))!.parent!;
      const result = { labels: labels.map((host) => [textOf(host), host.props.title]), children: parent.children.length };
      mounted.screen.unmount();
      return result;
    };

    const bare = header('');
    const shown = header('Allow everything');
    expect([bare.labels, shown.labels, shown.children - bare.children]).toEqual([[], [['Allow everything', 'Permissions: Allow everything']], 1]);
  });

  it('attaches the terminal again when its tab changes', () => {
    const tab = (generation: number): TerminalTab => ({ id: 'd1', kind: 'board', title: 'claude', exited: false, generation });
    const first = tab(1);
    const { hub, update } = mountView(card('d1', 'working'), false);
    const attached = () => hub.attach.mock.calls.map(([id]) => id);

    update({ tab: first });
    update({ tab: first });
    expect(attached()).toEqual(['d1']);
    update({ tab: tab(2) });
    expect(attached()).toEqual(['d1', 'd1']);
  });

  it('the session header shows a colour dot only for a coloured card', () => {
    const view = card('p1', 'working');
    const { screen, update } = mountView(view, false, { projectName: 'demo' });
    const classesOf = (host: { props: Record<string, unknown> }) => String(host.props.className ?? '').split(' ');
    const dots = () => screen.all((host) => classesOf(host).includes('tag-dot'));

    // The project is in the top bar: the header starts with the Board button and the title, and does not name the project again.
    const head = screen.find((host) => host.tag === 'header')!;
    expect([textOf(screen.find((host) => classesOf(host).includes('bsess-back'))!).trim(), screen.all((host) => classesOf(host).includes('bsess-project')).length, textOf(head).includes('demo')]).toEqual(['Board', 0, false]);

    expect(dots()).toHaveLength(0);
    update({ card: { ...view, color: 'orange' } });
    expect(dots().map((host) => host.props['data-tag'])).toEqual(['orange']);
    const hosts = screen.all(() => true);
    const at = (match: (host: (typeof hosts)[number]) => boolean) => hosts.findIndex(match);
    expect(at((host) => classesOf(host).includes('tag-dot'))).toBeGreaterThanOrEqual(0);
    expect(at((host) => classesOf(host).includes('tag-dot'))).toBeLessThan(at((host) => classesOf(host).includes('bsess-title-text')));
    update({ card: { ...view, color: 'red' } });
    expect(dots().map((host) => host.props['data-tag'])).toEqual(['red']);
    update({ card: { ...view, color: null } });
    expect(dots()).toHaveLength(0);
  });

  it('the header menu offers the colour row; picking sends board.card.color for this card and closes the menu', () => {
    const { screen, send } = mountView(card('p1', 'working', { color: 'blue' }), false);
    const menu = () => screen.find((host) => host.props.role === 'menu');
    const radio = (name: string) => screen.all((host) => host.props.role === 'menuitemradio').find((host) => host.props['aria-label'] === name)!;

    screen.fire(screen.find((host) => host.props['aria-haspopup'] === 'menu')!, 'onClick');
    expect(screen.find((host) => host.props.role === 'group')?.props['aria-label']).toBe('Session colour');
    expect(String(radio('Blue').props['aria-checked'])).toBe('true');
    screen.fire(radio('Pink'), 'onClick');
    expect([send.mock.calls.map(([message]) => message), menu()]).toEqual([[{ type: 'board.card.color', cardId: 'p1', color: 'pink' }], undefined]);
  });
});
