import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardClientMessage, CardView } from '@ide/protocol';
import { SessionView } from '../src/board/SessionView';
import type { TerminalHub } from '../src/terminal/terminal-hub';
import { card } from './board-fixtures';
import { mountTree, textOf } from './fake-tree';

// No DOM here, so the view's host elements are read and driven directly. Contract the view keeps for that: only hooks from 'react', no portal;
// Resume and Start again are <button> elements whose text is exactly that. Refs are filled after a component's first effects run,
// so attaching the terminal to its host is not observable here; the hub is a fake that only records what it is asked.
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

function mountView(initial: CardView, initiallyVisible = true) {
  const state = { card: initial, visible: initiallyVisible };
  const hub = { attach: vi.fn(), fit: vi.fn(), focus: vi.fn() } as unknown as TerminalHub;
  const send = vi.fn<(message: BoardClientMessage) => void>();
  const onBack = vi.fn();
  // The screen is rendered from `state`, which the tests change before reading the tree again, as a parent passing new props does.
  function Harness() {
    return <SessionView card={state.card} hub={hub} visible={state.visible} send={send} onBack={onBack} permissionLabel="Permissions: CLI settings" />;
  }
  const screen = mountTree(<Harness />);
  const update = (next: Partial<typeof state>) => {
    Object.assign(state, next);
    void screen.tree;
  };
  const buttons = () => screen.all((host) => host.tag === 'button');
  const button = (label: string) => buttons().find((host) => textOf(host).trim() === label);
  const seen = () => send.mock.calls.map(([message]) => message).filter((message) => message.type === 'board.card.seen');
  return { screen, send, update, button, seen };
}

describe('SessionView', () => {
  it('offers Resume only with a session id', () => {
    const offered = (view: CardView) => {
      const mounted = mountView(view, false);
      const result = [mounted.button('Resume') !== undefined, mounted.button('Start again') !== undefined];
      mounted.screen.unmount();
      return result;
    };

    expect([
      offered(card('d1', 'stopped', { engineSessionId: 'sess-1' })),
      offered(card('d1', 'stopped', { engineSessionId: null })),
      offered(card('d2', 'working', { engineSessionId: 'sess-2' })),
    ]).toEqual([[true, false], [false, true], [false, false]]);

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
});
