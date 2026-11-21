import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState, type ComponentProps, type ReactElement } from 'react';
import { EMPTY_CONTROL } from '@ide/protocol';
import type { BackgroundAiStatus, C4Container, C4Model, CardControl, CardPlanView, CardReviewView, CardView, ClientMessage, EngineAccountsView, MapOverview, MapSnapshot, OverviewGroup } from '@ide/protocol';
import { SessionView } from '../src/board/SessionView';
import type { PlanOverlay } from '../src/plan/overlay';
import { availableTabs, freshMemory, SchemePane, showsToggle, type SchemeMemory, type SchemeResult, type SchemeTab } from '../src/scheme/SchemePane';
import { Splitter } from '../src/scheme/Splitter';
import type { TerminalHub } from '../src/terminal/terminal-hub';
import { card } from './board-fixtures';
import { mount } from './fake-hooks';
import { descendants, mountTree, textOf, type Host } from './fake-tree';
import { memoryStorage } from './memory-storage';
import { demoSnapshot } from './snapshot';

// No DOM here, so the view's host elements are read and driven directly. Contract the view keeps for that: only hooks from 'react', no portal;
// the pane is an <aside> with class "scheme" inside div.bsess-body; the toggle is a <button> whose text is exactly "Scheme" with aria-pressed;
// the tabs are role="tab" inside role="tablist" next to a role="tabpanel"; the close button has aria-label "Close scheme"; the splitter is role="separator".
// The width of the body comes from a ResizeObserver on it (entry.contentRect.width, or the element's clientWidth) or a window resize, read once
// the body's ref is set; the first effects of a component run before refs are filled, so the observer is set up by an effect that runs again
// when the pane opens, or by a callback ref.
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

// The map views are stand-ins that show up as <div data-view="overview" | "pending" | "c4"> and keep the props they were given, so a test reads
// what the pane hands them. Contract the pane keeps for the Overview and C4 bodies: each view sits inside one ReactFlowProvider (stand-in:
// <div data-flow>), the C4 view inside one PlanOverlayContext.Provider (stand-in: <div data-overlay>, which keeps the value it was given).
// The pane hands C4View a `dragging` ref ({ current: true } while a splitter drag is on) and hands both OverviewView and C4View an
// `onSelectionChange(held)` that they call with true while the map holds a selection and with false once it is cleared. The refit on a pane
// resize lives in C4View (it knows needFit and the marked nodes), so the pane itself never calls fitView.
const seen = vi.hoisted(() => ({
  overview: [] as Record<string, unknown>[],
  pending: [] as Record<string, unknown>[],
  c4: [] as Record<string, unknown>[],
  overlays: [] as unknown[],
  fit: vi.fn(),
}));
vi.mock('../src/overview/OverviewView', async () => {
  const { createElement } = await import('react');
  return {
    OverviewView: (props: Record<string, unknown>) => (seen.overview.push(props), createElement('div', { 'data-view': 'overview' })),
    OverviewPending: (props: Record<string, unknown>) => (seen.pending.push(props), createElement('div', { 'data-view': 'pending' })),
  };
});
vi.mock('../src/c4/C4View', async () => {
  const { createElement } = await import('react');
  return { C4View: (props: Record<string, unknown>) => (seen.c4.push(props), createElement('div', { 'data-view': 'c4' })) };
});
vi.mock('@xyflow/react', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<typeof import('@xyflow/react')>()),
    ReactFlowProvider: ({ children }: { children?: unknown }) => createElement('div', { 'data-flow': '' }, children as never),
    useReactFlow: () => ({ fitView: seen.fit }),
  };
});
vi.mock('../src/plan/overlay', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/plan/overlay')>();
  const { createElement } = await import('react');
  const Provider = ({ value, children }: { value: unknown; children?: unknown }) => (seen.overlays.push(value), createElement('div', { 'data-overlay': '' }, children as never));
  return { ...real, PlanOverlayContext: Object.assign(Object.create(real.PlanOverlayContext), { Provider }) };
});

const noop = () => undefined;
class FakeNode {}

type Listener = (event: unknown) => void;
const resizeListeners = new Set<Listener>();
const fakeDocument = { activeElement: null as unknown, addEventListener: noop, removeEventListener: noop };
let store: Storage;

interface Sized {
  clientWidth?: number;
  offsetWidth?: number;
  getBoundingClientRect?: () => unknown;
}

// Every live ResizeObserver, with what it watches, so a test can resize the elements and tell the observers.
class FakeResizeObserver {
  static live = new Set<FakeResizeObserver>();
  readonly targets: Sized[] = [];
  constructor(private readonly callback: (entries: unknown[]) => void) {
    FakeResizeObserver.live.add(this);
  }
  observe = (target: Sized) => void this.targets.push(target);
  unobserve = noop;
  disconnect = () => void FakeResizeObserver.live.delete(this);
  notify(width: number) {
    const entries = this.targets.map((target) => {
      target.clientWidth = width;
      target.offsetWidth = width;
      target.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: width, bottom: 600, width, height: 600 });
      return { target, contentRect: { width, height: 600 }, borderBoxSize: [{ inlineSize: width, blockSize: 600 }], contentBoxSize: [{ inlineSize: width, blockSize: 600 }] };
    });
    if (entries.length > 0) this.callback(entries);
  }
}

/** The session body takes this width: observers are told, and so is a window resize listener. */
function resizeBodyTo(width: number) {
  for (const observer of [...FakeResizeObserver.live]) observer.notify(width);
  for (const listener of [...resizeListeners]) listener({ type: 'resize' });
}

beforeEach(() => {
  vi.useFakeTimers();
  seen.overview.length = seen.pending.length = seen.c4.length = seen.overlays.length = 0;
  seen.fit.mockClear();
  resizeListeners.clear();
  FakeResizeObserver.live.clear();
  fakeDocument.activeElement = null;
  store = memoryStorage();
  vi.stubGlobal('window', {
    addEventListener: (type: string, listener: Listener) => void (type === 'resize' && resizeListeners.add(listener)),
    removeEventListener: (type: string, listener: Listener) => void (type === 'resize' && resizeListeners.delete(listener)),
    requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(0), 0),
    cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (handle: number) => clearTimeout(handle),
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: store,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('localStorage', store);
  vi.stubGlobal('document', fakeDocument);
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const planView = (overrides: Partial<CardPlanView> = {}): CardPlanView => ({
  id: 'plan-1', revision: 1, title: 'Add retries', summary: 'Retry failed sends', parts: [], links: [], status: 'pending', editedBeforeAnswer: [],
  worktreeOutside: false, indexReady: true, gitless: false, proposedAt: 100, decidedAt: null, ...overrides,
});

const reviewView = (overrides: Partial<CardReviewView> = {}): CardReviewView => ({
  id: 'review-1', source: 'agent', summary: null, files: [], links: [], planId: null, status: 'pending', spanFrom: 0, computedAt: 200, decidedAt: null,
  worktreeOutside: false, gitless: false, ...overrides,
});

const controlOf = (overrides: Partial<CardControl> = {}): CardControl => ({ ...EMPTY_CONTROL, ...overrides });

const overview: MapOverview = { state: 'ready', error: null, basedOnCurrentMap: true, groups: [], links: [], labels: [] };
const container: C4Container = {
  id: 'container:backend', name: 'backend', role: 'api', tech: 'Python', launch: [], entryFiles: [], entryMissing: [], files: 1, components: [], componentLinks: [], group: null, evidence: [],
};
const group: OverviewGroup = { id: 'group:api', name: 'API', summary: 'HTTP entry points', lane: 'interface', noise: false, files: 3, components: [] };
const c4Of = (containers: C4Container[]): C4Model => ({ containers, externals: [], links: [], tooling: [], warnings: [] });

const ready: BackgroundAiStatus = { state: 'ready', engine: 'claude', modelId: 'haiku', note: null };
const off: BackgroundAiStatus = { state: 'off', reason: 'choice', engine: null, hint: 'Pick a model in Settings.' };

const classesOf = (host: Host): string[] => String(host.props.className ?? '').split(' ');
const selected = (host: Host): boolean => String(host.props['aria-selected']) === 'true';
/** The element a ref holds: the test's stand-in DOM node, whose focus() is a spy. */
const refOf = (host: Host) => (host.props.ref as { current: { focus: ReturnType<typeof vi.fn> } } | undefined)?.current;
/** The stand-in DOM node a ResizeObserver watches, found by the class of its element: the terminal's host, the session body. */
const observedNode = (className: string) =>
  [...FakeResizeObserver.live].flatMap((observer) => observer.targets).find((target) => String((target as { getAttribute?: (name: string) => unknown }).getAttribute?.('className') ?? '').split(' ').includes(className)) as
    | { clientWidth: number; clientHeight: number; querySelector: ReturnType<typeof vi.fn> }
    | undefined;

// The elements a component returned, before anything below it is rendered: what React hands to its children when only that component has rendered again.
const elementsOf = (node: unknown): ReactElement<Record<string, unknown>>[] => {
  if (Array.isArray(node)) return node.flatMap(elementsOf);
  if (typeof node !== 'object' || node === null || !('props' in node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  return [element, ...elementsOf(element.props.children)];
};
const wordsOf = (node: unknown): string => (Array.isArray(node) ? node.map(wordsOf).join('') : typeof node === 'string' ? node : '');

const paneProps = (view: CardView, overrides: Partial<ComponentProps<typeof SchemePane>> = {}): ComponentProps<typeof SchemePane> => ({
  card: view, tab: 'plan', onTab: vi.fn(), onClose: vi.fn(), expanded: false, onExpand: vi.fn(), width: 560, onWidth: vi.fn(), stacked: false, snapshot: null, send: vi.fn(() => true), results: new Map(), drafts: [],
  onDrafts: vi.fn(), hub: { attach: vi.fn(), fit: vi.fn(), focus: vi.fn() } as unknown as TerminalHub, backgroundAi: ready, onOpenSettings: vi.fn(), ...overrides,
});

// How long a press lets the fake clock run: past the pane's 220 ms opening.
const SETTLE_MS = 300;

function mountView(initial: CardView, extras: { snapshot?: MapSnapshot | null; scheme?: SchemeMemory; root?: string; accounts?: EngineAccountsView[]; prepare?: () => void } = {}) {
  const state = { card: initial, snapshot: extras.snapshot ?? null };
  const hub = { attach: vi.fn((_id: string, _host: unknown) => true), fit: vi.fn(), focus: vi.fn() };
  const send = vi.fn<(message: ClientMessage) => boolean>(() => true);
  const onBack = vi.fn();
  const onRestart = vi.fn<(cardId: string, size?: { cols: number; rows: number }) => string | null>(() => 'restart-1');
  // Stands for the layers above the session view (the board's Esc handler): whatever the pane does not stop reaches it.
  const outerKeys = vi.fn();
  const results = new Map<string, SchemeResult>();
  // What the board keeps: the pane memory the view reports and the toast line it asks for.
  const onScheme = vi.fn<(memory: SchemeMemory) => void>();
  const onNotice = vi.fn<(text: string) => void>();
  function Harness() {
    return (
      <div onKeyDown={outerKeys}>
        <SessionView
          card={state.card} hub={hub as unknown as TerminalHub} visible send={send} sendAny={send} onBack={onBack} onRestart={onRestart} accounts={extras.accounts} permissionLabel=""
          snapshot={state.snapshot} projectName="demo" root={extras.root ?? '/work/demo'} results={results} drafts={[]} onDrafts={vi.fn()} backgroundAi={ready}
          onOpenSettings={vi.fn()} scheme={extras.scheme} onScheme={onScheme} onNotice={onNotice}
        />
      </div>
    );
  }
  const screen = mountTree(<Harness />);
  // The nodes exist now and the timers have not run: a test can stand in for what a node answers before the view asks.
  extras.prepare?.();
  // The focus the view takes when it opens settles before anything below runs.
  vi.runOnlyPendingTimers();
  hub.focus.mockClear();
  const update = (next: Partial<typeof state>) => {
    Object.assign(state, next);
    void screen.tree;
  };
  const button = (label: string) => screen.all((host) => host.tag === 'button').find((host) => textOf(host).trim() === label);
  const toggle = () => button('Scheme');
  const pressed = () => String(toggle()?.props['aria-pressed']);
  const pane = () => screen.find((host) => host.tag === 'aside' && classesOf(host).includes('scheme'));
  const tabs = () => screen.all((host) => host.props.role === 'tab');
  const separator = () => screen.find((host) => host.props.role === 'separator');
  const closeButton = () => screen.find((host) => host.tag === 'button' && host.props['aria-label'] === 'Close scheme');
  const expandButton = () => screen.find((host) => host.tag === 'button' && classesOf(host).includes('scheme-expand'));
  const terminal = () => screen.find((host) => host.props['aria-label'] === 'Terminal');
  const maximised = () => classesOf(screen.find((host) => classesOf(host).includes('bsess-body'))!).includes('is-scheme-max');
  const liveText = () => screen.all((host) => host.props['aria-live'] === 'polite').map(textOf).join('|');
  const sent = () => send.mock.calls.map(([message]) => message);
  const press = (host: Host | undefined, what: string) => {
    if (!host) throw new Error(`${what} is missing`);
    screen.fire(host, 'onClick');
    vi.advanceTimersByTime(SETTLE_MS);
  };
  return { screen, hub, send, onBack, onRestart, outerKeys, results, onScheme, onNotice, update, button, toggle, pressed, pane, tabs, separator, closeButton, expandButton, terminal, maximised, liveText, sent, press };
}

describe('scheme pane', () => {
  it('availableTabs follows the content', () => {
    const withPlan = controlOf({ plan: planView() });
    const full = { ...demoSnapshot(), overview, c4: c4Of([container]) };

    expect(availableTabs(EMPTY_CONTROL, null)).toEqual(['review']);
    expect(availableTabs(controlOf({ review: reviewView() }), null)).toEqual(['review']);
    expect(availableTabs(withPlan, null)).toEqual(['plan', 'review']);
    expect(availableTabs(controlOf({ plan: planView({ status: 'approved', decidedAt: 150 }) }), null)).toEqual(['plan', 'review']);
    expect(availableTabs(EMPTY_CONTROL, { ...demoSnapshot(), overview })).toEqual(['review', 'overview']);
    expect(availableTabs(EMPTY_CONTROL, { ...demoSnapshot(), c4: c4Of([container]) })).toEqual(['review', 'c4']);
    expect(availableTabs(EMPTY_CONTROL, { ...demoSnapshot(), c4: c4Of([]) })).toEqual(['review']);
    expect(availableTabs(withPlan, full)).toEqual(['plan', 'review', 'overview', 'c4']);
  });

  it('the toggle shows on an agent card without a plan', () => {
    const agent = card('p1', 'working');
    const shell = card('s1', 'idle', { engine: 'shell' });
    expect([showsToggle(agent, null), showsToggle(card('p2', 'idle', { engine: 'codex' }), null), showsToggle(card('p3', 'idle', { engine: 'opencode' }), demoSnapshot()), showsToggle(shell, null)])
      .toEqual([true, true, true, false]);

    const pressed = (view: CardView) => {
      const mounted = mountView(view);
      const toggle = mounted.toggle();
      mounted.screen.unmount();
      return toggle === undefined ? null : String(toggle.props['aria-pressed']);
    };
    expect([pressed(agent), pressed(shell)]).toEqual(['false', null]);
  });

  it('the toggle on a fresh card opens on Review', () => {
    const mounted = mountView(card('p1', 'working'));
    expect([mounted.pane(), mounted.pressed()]).toEqual([undefined, 'false']);

    mounted.press(mounted.toggle(), 'the Scheme toggle');
    expect(mounted.pane()).toBeDefined();
    expect(mounted.pressed()).toBe('true');
    expect(mounted.tabs().map((tab) => [textOf(tab).trim(), selected(tab)])).toEqual([['Review', true]]);
    expect(mounted.screen.find((host) => host.props.role === 'tablist')).toBeDefined();
    expect(mounted.screen.find((host) => host.props.role === 'tabpanel')).toBeDefined();
    expect(mounted.separator()).toBeDefined();
  });

  it('opening Review without a review asks for one', () => {
    const fresh = mountView(card('p1', 'working'));
    expect(fresh.sent()).toEqual([]);
    fresh.press(fresh.toggle(), 'the Scheme toggle');
    expect(fresh.sent()).toEqual([{ type: 'board.review.refresh', requestId: expect.any(String), cardId: 'p1' }]);

    const reviewed = mountView(card('p2', 'working', { control: controlOf({ review: reviewView() }) }));
    reviewed.press(reviewed.toggle(), 'the Scheme toggle');
    expect(reviewed.pane()).toBeDefined();
    expect(reviewed.sent()).toEqual([]);

    // A last tab that is gone is not remembered: the plan went away, so the pane opens on Review and asks.
    const gone = mountView(card('p3', 'needs-you', { control: controlOf({ plan: planView() }) }));
    gone.update({ card: card('p3', 'needs-you', { control: controlOf({ plan: planView({ proposedAt: 500 }) }) }) });
    gone.press(gone.closeButton(), 'the Close scheme button');
    gone.update({ card: card('p3', 'working') });
    gone.press(gone.toggle(), 'the Scheme toggle');
    expect([gone.tabs().filter(selected).map((tab) => textOf(tab).trim()), gone.sent()]).toEqual([['Review'], [{ type: 'board.review.refresh', requestId: expect.any(String), cardId: 'p3' }]]);
  });

  it('close returns focus to the terminal', () => {
    const mounted = mountView(card('p1', 'working'));
    mounted.press(mounted.toggle(), 'the Scheme toggle');
    mounted.hub.focus.mockClear();

    mounted.press(mounted.closeButton(), 'the Close scheme button');
    expect(mounted.hub.focus).toHaveBeenCalledWith('p1');
    expect([mounted.pane(), mounted.pressed()]).toEqual([undefined, 'false']);

    // A stopped card has no terminal to type in: the focus goes to its Resume button.
    const stopped = mountView(card('d1', 'stopped', { engineSessionId: 'sess-1' }));
    stopped.press(stopped.toggle(), 'the Scheme toggle');
    const resumeFocus = () => refOf(stopped.button('Resume')!)!.focus.mock.calls.length;
    const before = resumeFocus();
    stopped.press(stopped.closeButton(), 'the Close scheme button');
    expect([stopped.hub.focus.mock.calls, resumeFocus() - before]).toEqual([[], 1]);
  });

  it('the first Esc in the pane returns to the terminal and does not leave the session', () => {
    const mounted = mountView(card('p1', 'working'));
    mounted.press(mounted.toggle(), 'the Scheme toggle');
    mounted.hub.focus.mockClear();

    const [firstTab] = mounted.tabs();
    if (!firstTab || !mounted.closeButton()) throw new Error('the pane has no tab or no Close scheme button');
    mounted.screen.fire(firstTab, 'onKeyDown', { key: 'Escape' });
    mounted.screen.fire(mounted.closeButton()!, 'onKeyDown', { key: 'Escape' });
    expect(mounted.hub.focus).toHaveBeenCalledWith('p1');
    expect(mounted.outerKeys).not.toHaveBeenCalled();
    expect(mounted.onBack).not.toHaveBeenCalled();

    // Esc that ends an input method's composition, or that a field inside already took, is not a command for the pane.
    mounted.hub.focus.mockClear();
    mounted.screen.fire(firstTab, 'onKeyDown', { key: 'Escape', nativeEvent: { isComposing: true } });
    mounted.screen.fire(firstTab, 'onKeyDown', { key: 'Escape', defaultPrevented: true });
    expect(mounted.hub.focus).not.toHaveBeenCalled();

    // Outside the pane the same key still reaches the layers above.
    mounted.outerKeys.mockClear();
    mounted.screen.fire(mounted.screen.all((host) => host.tag === 'button').find((host) => textOf(host).includes('Board'))!, 'onKeyDown', { key: 'Escape' });
    expect(mounted.outerKeys).toHaveBeenCalledTimes(1);
  });

  it('the not-connected bar shows without a plan', () => {
    const sentence = 'CodeRay tools are not connected to this agent. Plans will not show.';
    const shown = (view: CardView) => {
      const mounted = mountView(view);
      const result = textOf(mounted.screen.tree).includes(sentence);
      mounted.screen.unmount();
      return result;
    };
    expect([
      shown(card('p1', 'working', { control: controlOf({ mcpConnected: false }) })),
      shown(card('p2', 'working', { control: controlOf({ mcpConnected: null }) })),
      shown(card('p3', 'working', { control: controlOf({ mcpConnected: true }) })),
    ]).toEqual([true, false, false]);

    // The bar belongs to the card, not to the pane: it is there with the pane closed.
    expect(mountView(card('p1', 'working', { control: controlOf({ mcpConnected: false }) })).pane()).toBeUndefined();
  });

  it('Connect types /mcp without Enter into claude and points to the MCP settings for codex and opencode', () => {
    const bar = (engine: CardView['engine']) => mountView(card('p1', 'working', { engine, control: controlOf({ mcpConnected: false }) }));

    const claude = bar('claude');
    claude.press(claude.button('Connect'), 'the Connect button');
    expect(claude.sent()).toEqual([{ type: 'terminal.input', id: 'p1', data: '/mcp' }]);
    expect([claude.hub.focus.mock.calls, claude.onNotice.mock.calls]).toEqual([[['p1']], []]);

    for (const [engine, notice] of [['codex', 'Check the MCP settings in Codex'], ['opencode', 'Check the MCP settings in opencode']] as const) {
      const other = bar(engine);
      other.press(other.button('Connect'), 'the Connect button');
      expect([engine, other.sent(), other.onNotice.mock.calls]).toEqual([engine, [], [[notice]]]);
    }
  });

  it('the not-connected bar is hidden on a stopped or failed card', () => {
    const shown = (view: CardView) => {
      const mounted = mountView(view);
      const result = textOf(mounted.screen.tree).includes('CodeRay tools are not connected to this agent. Plans will not show.');
      mounted.screen.unmount();
      return result;
    };
    const control = controlOf({ mcpConnected: false });
    expect([
      shown(card('p1', 'working', { control })),
      shown(card('p2', 'stopped', { engineSessionId: 'sess-1', control })),
      shown(card('p3', 'failed', { failure: 'Error: not signed in', control })),
    ]).toEqual([true, false, false]);
  });

  it('a card opened with a plan or review waiting opens the pane on it, and it stays closed once the owner closes it until something new arrives', () => {
    const tabOf = (mounted: ReturnType<typeof mountView>) => mounted.tabs().filter(selected).map((tab) => textOf(tab).trim());
    const withPlan = card('p1', 'needs-you', { control: controlOf({ plan: planView() }) });
    const withReview = card('p2', 'needs-you', { control: controlOf({ review: reviewView() }) });
    const answered = card('p3', 'working', { control: controlOf({ plan: planView({ status: 'approved', decidedAt: 150 }), review: reviewView({ status: 'accepted', decidedAt: 250 }) }) });
    const opened = (view: CardView) => mountView(view, { scheme: freshMemory(view.control) });

    const planned = opened(withPlan);
    expect([planned.pane() !== undefined, planned.pressed(), tabOf(planned)]).toEqual([true, 'true', ['Plan']]);
    const reviewed = opened(withReview);
    expect([reviewed.pane() !== undefined, tabOf(reviewed)]).toEqual([true, ['Review']]);
    expect(opened(answered).pane()).toBeUndefined();
    const pill = (mounted: ReturnType<typeof mountView>) => mounted.screen.all((host) => classesOf(host).includes('bsess-chip')).map((host) => textOf(host).trim());
    expect([pill(planned), pill(reviewed)]).toEqual([['Needs you · plan ready'], ['Needs you · review']]);

    // The board hands the memory back when the card is shown again: closed stays closed, a new proposal opens it.
    planned.press(planned.toggle(), 'the Scheme toggle');
    expect(planned.pane()).toBeUndefined();
    const kept = planned.onScheme.mock.calls.at(-1)![0];
    planned.screen.unmount();
    const again = mountView(withPlan, { scheme: kept });
    expect([again.pane(), again.pressed()]).toEqual([undefined, 'false']);
    again.update({ card: card('p1', 'needs-you', { control: controlOf({ plan: planView({ revision: 2, proposedAt: 400 }) }) }) });
    expect(again.pane()).toBeDefined();
  });

  it('a review the core does not answer in 15 s says so and offers Try again', () => {
    const mounted = mountView(card('p1', 'working'));
    const text = () => textOf(mounted.screen.tree);
    const asks = () => mounted.sent().filter((message) => message.type === 'board.review.refresh');
    mounted.press(mounted.toggle(), 'the Scheme toggle');
    expect([asks().length, text().includes('Reading the real diff'), text().includes('The CodeRay core did not answer.')]).toEqual([1, true, false]);

    vi.advanceTimersByTime(15_000 - 1 - SETTLE_MS);
    expect(text().includes('The CodeRay core did not answer.')).toBe(false);
    vi.advanceTimersByTime(1);
    expect([text().includes('The CodeRay core did not answer.'), text().includes('Reading the real diff'), mounted.button('Try again') !== undefined]).toEqual([true, false, true]);

    // Try again asks once more, with a new request, and waits again.
    mounted.press(mounted.button('Try again'), 'the Try again button');
    const [first, second] = asks();
    expect([asks().length, first!.requestId === second!.requestId, text().includes('Reading the real diff'), text().includes('The CodeRay core did not answer.')]).toEqual([2, false, true, false]);

    // An answer that is an error shows as it is, without waiting.
    mounted.results.set((second as { requestId: string }).requestId, { error: 'The review could not be computed.' });
    mounted.update({});
    expect([text().includes('The review could not be computed.'), text().includes('Reading the real diff')]).toEqual([true, false]);

    // Without a connection to the core nothing is asked, and the pane says so.
    const offline = mountView(card('p2', 'working'));
    offline.send.mockReturnValue(false);
    offline.press(offline.toggle(), 'the Scheme toggle');
    expect([textOf(offline.screen.tree).includes('Not connected to the CodeRay core.'), offline.button('Try again') !== undefined]).toEqual([true, true]);
  });

  it('a splitter drag moves the pane as it goes but refits the terminal and keeps the size once, on release', () => {
    const mounted = mountView(card('p1', 'working'), { root: '/work/drag' });
    mounted.press(mounted.toggle(), 'the Scheme toggle');
    resizeBodyTo(1200);
    const size = () => Number(mounted.separator()!.props['aria-valuenow']);
    expect(size()).toBe(528);
    const writes = vi.spyOn(store, 'setItem');
    mounted.hub.fit.mockClear();
    const pointer = (name: string, clientX: number) => mounted.screen.fire(mounted.separator()!, name, { button: 0, pointerId: 1, clientX, clientY: 300 });

    // Pulling the splitter toward the terminal grows the pane, every move shows, and the layout around settles after each.
    pointer('onPointerDown', 700);
    const sizes: number[] = [];
    for (const x of [680, 660, 640, 620]) {
      pointer('onPointerMove', x);
      resizeBodyTo(1200);
      sizes.push(size());
    }
    expect(sizes).toEqual([548, 568, 588, 608]);
    expect([mounted.hub.fit.mock.calls, writes.mock.calls]).toEqual([[], []]);

    pointer('onPointerUp', 620);
    vi.advanceTimersByTime(SETTLE_MS);
    expect([mounted.hub.fit.mock.calls, writes.mock.calls]).toEqual([[['p1']], [['coderay.scheme.width./work/drag', '608']]]);

    // A key step is its own gesture: kept at once.
    writes.mockClear();
    mounted.screen.fire(mounted.separator()!, 'onKeyDown', { key: 'ArrowLeft' });
    expect([size(), writes.mock.calls]).toEqual([624, [['coderay.scheme.width./work/drag', '624']]]);
  });

  it('a pane that goes in the middle of a drag leaves the terminal fitting again', () => {
    const mounted = mountView(card('p1', 'working'), { root: '/work/drag-gone' });
    mounted.press(mounted.toggle(), 'the Scheme toggle');
    resizeBodyTo(1200);
    const pointer = (name: string, clientX: number) => mounted.screen.fire(mounted.separator()!, name, { button: 0, pointerId: 1, clientX, clientY: 300 });
    pointer('onPointerDown', 700);
    pointer('onPointerMove', 660);

    // The pointer is still down when the pane closes: no release ever reaches the splitter.
    mounted.press(mounted.closeButton(), 'the Close scheme button');
    expect(mounted.pane()).toBeUndefined();

    mounted.hub.fit.mockClear();
    resizeBodyTo(1200);
    expect(mounted.hub.fit.mock.calls).toEqual([['p1']]);
  });

  it('a pane closed in the middle of a drag keeps the width it was dragged to', () => {
    const mounted = mountView(card('p1', 'working'), { root: '/work/drag-kept' });
    mounted.press(mounted.toggle(), 'the Scheme toggle');
    resizeBodyTo(1200);
    const writes = vi.spyOn(store, 'setItem');
    const pointer = (name: string, clientX: number) => mounted.screen.fire(mounted.separator()!, name, { button: 0, pointerId: 1, clientX, clientY: 300 });
    pointer('onPointerDown', 700);
    pointer('onPointerMove', 660);
    expect(writes.mock.calls).toEqual([]);

    mounted.press(mounted.closeButton(), 'the Close scheme button');
    expect(writes.mock.calls).toEqual([['coderay.scheme.width./work/drag-kept', '568']]);

    // Opened again it is that wide.
    mounted.press(mounted.toggle(), 'the Scheme toggle');
    expect(Number(mounted.separator()!.props['aria-valuenow'])).toBe(568);
  });

  it('a bare click on the splitter does not refit the terminal and leaves the size and the later refits alone', () => {
    const mounted = mountView(card('p1', 'working'), { root: '/work/drag-click' });
    mounted.press(mounted.toggle(), 'the Scheme toggle');
    resizeBodyTo(1200);
    const size = () => Number(mounted.separator()!.props['aria-valuenow']);
    const before = size();
    const writes = vi.spyOn(store, 'setItem');
    mounted.hub.fit.mockClear();
    const pointer = (name: string) => mounted.screen.fire(mounted.separator()!, name, { button: 0, pointerId: 1, clientX: 700, clientY: 300 });

    pointer('onPointerDown');
    pointer('onPointerUp');
    vi.advanceTimersByTime(SETTLE_MS);
    expect([mounted.hub.fit.mock.calls, writes.mock.calls, size()]).toEqual([[], [], before]);

    // The click is over: the terminal follows its own size again.
    resizeBodyTo(1200);
    expect(mounted.hub.fit.mock.calls).toEqual([['p1']]);
  });

  it('announces each status change of the card once in the live region, not in the pill', () => {
    const announced = (steps: [CardView, string][], first: CardView) => {
      const mounted = mountView(first);
      const spoken = () => mounted.screen.all((host) => host.props.role === 'status' || host.props.role === 'alert' || host.props['aria-live'] !== undefined);
      const pills = () => mounted.screen.all((host) => classesOf(host).includes('bsess-chip'));
      const liveAbove = (host: Host): boolean => {
        for (let node: Host | null = host; node; node = node.parent) if (node.props['aria-live'] !== undefined || node.props.role === 'status' || node.props.role === 'alert') return true;
        return false;
      };
      expect([mounted.liveText(), pills().length]).toEqual(['', 1]);
      const seen: string[] = [];
      for (const [next, text] of steps) {
        mounted.update({ card: next });
        seen.push(mounted.liveText());
        // The same status rendered again says nothing new and nothing twice.
        mounted.update({ card: { ...next } });
        expect(mounted.liveText()).toBe(text);
        expect(spoken().map(textOf).filter((spokenText) => spokenText.includes(text))).toHaveLength(1);
        expect(pills().some(liveAbove)).toBe(false);
      }
      mounted.screen.unmount();
      return seen;
    };

    expect(announced([
      [card('p1', 'idle'), 'Idle'],
      [card('p1', 'working'), 'Working'],
      [card('p1', 'needs-you'), 'Needs you'],
      [card('p1', 'stopped', { engineSessionId: 'sess-1' }), 'Stopped'],
    ], card('p1', 'working'))).toEqual(['Idle', 'Working', 'Needs you', 'Stopped']);
    expect(announced([[card('p2', 'failed', { failure: 'Error: not signed in' }), 'Failed']], card('p2', 'working'))).toEqual(['Failed']);
  });

  it('Esc in the pane on a stopped card puts the focus on Resume, as Close does', () => {
    const stopped = mountView(card('d1', 'stopped', { engineSessionId: 'sess-1' }));
    stopped.press(stopped.toggle(), 'the Scheme toggle');
    const resumeFocus = () => refOf(stopped.button('Resume')!)!.focus.mock.calls.length;
    const before = resumeFocus();
    stopped.hub.focus.mockClear();
    stopped.screen.fire(stopped.tabs()[0]!, 'onKeyDown', { key: 'Escape' });
    expect([stopped.hub.focus.mock.calls, resumeFocus() - before]).toEqual([[], 1]);
  });

  it('a review that cannot be asked for shows its error at once, without the parent rendering again', () => {
    const send = vi.fn<(message: ClientMessage) => boolean>(() => false);
    const props = {
      card: card('p1', 'working'), hub: { attach: vi.fn(() => true), fit: vi.fn(), focus: vi.fn() } as unknown as TerminalHub, visible: true, send, sendAny: send, onBack: vi.fn(), onRestart: vi.fn(),
      permissionLabel: '', snapshot: null, projectName: 'demo', root: '/work/demo', results: new Map(), drafts: [], onDrafts: vi.fn(), backgroundAi: ready,
      onOpenSettings: vi.fn(),
    };
    // Only the session view renders, as when its own state changes: whatever it hands the pane after the click is all the pane gets.
    const view = mount(() => SessionView(props));
    const toggle = elementsOf(view.output).find((element) => element.type === 'button' && wordsOf(element.props.children) === 'Scheme')!;
    (toggle.props.onClick as (event: { detail: number }) => void)({ detail: 1 });

    const pane = elementsOf(view.output).find((element) => element.type === SchemePane)!;
    const shown = mountTree(pane);
    expect([send.mock.calls.length, textOf(shown.tree).includes('Not connected to the CodeRay core.'), shown.all((host) => host.tag === 'button' && textOf(host) === 'Try again').length]).toEqual([1, true, 1]);
  });

  it('shows no branch slot on a card without a branch', () => {
    const slots = (view: CardView) => {
      const mounted = mountView(view);
      const result = mounted.screen.all((host) => classesOf(host).includes('bsess-branch')).map((host) => textOf(host).trim());
      mounted.screen.unmount();
      return result;
    };
    expect([
      slots(card('p1', 'working')),
      slots(card('p2', 'working', { workdir: { path: '/work/demo', branch: 'feature/login' } })),
      slots(card('p3', 'working', { workdir: { path: '/work/demo', branch: null } })),
      slots(card('s1', 'idle', { engine: 'shell' })),
    ]).toEqual([[], ['feature/login'], [], []]);
  });

  it('announces a plan or review that arrives once, in the live region and not also in the pill', () => {
    const mounted = mountView(card('p1', 'working'));
    const spoken = () => mounted.screen.all((host) => host.props.role === 'status' || host.props.role === 'alert' || host.props['aria-live'] !== undefined).map(textOf).join('|');

    mounted.update({ card: card('p1', 'needs-you', { control: controlOf({ plan: planView() }) }) });
    expect(textOf(mounted.screen.tree).includes('Needs you · plan ready')).toBe(true);
    expect([spoken().includes('Plan ready'), spoken().includes('Needs you')]).toEqual([true, false]);

    mounted.update({ card: card('p1', 'needs-you', { control: controlOf({ plan: planView(), review: reviewView({ computedAt: 300 }) }) }) });
    expect(textOf(mounted.screen.tree).includes('Needs you · review')).toBe(true);
    expect([spoken().includes('Review ready'), spoken().includes('Needs you')]).toEqual([true, false]);
  });

  it('opening by itself keeps focus in the terminal', () => {
    const terminalInput = { focus: vi.fn(), blur: vi.fn(), closest: () => null, contains: () => false };
    fakeDocument.activeElement = terminalInput;
    const mounted = mountView(card('p1', 'working'));
    const focusCalls = () => mounted.screen.all((host) => refOf(host) !== undefined).reduce((sum, host) => sum + (refOf(host)?.focus.mock.calls.length ?? 0), terminalInput.focus.mock.calls.length);
    expect([mounted.pane(), mounted.liveText()]).toEqual([undefined, '']);

    // A plan arrives on the open card: the pane opens on it and says so, and nothing takes the focus.
    mounted.update({ card: card('p1', 'needs-you', { control: controlOf({ plan: planView() }) }) });
    vi.runOnlyPendingTimers();
    expect(mounted.pane()).toBeDefined();
    expect(mounted.tabs().map((tab) => [textOf(tab).trim(), selected(tab)])).toEqual([['Plan', true], ['Review', false]]);
    expect(mounted.liveText()).toContain('Plan ready');
    expect([fakeDocument.activeElement, mounted.hub.focus.mock.calls, focusCalls()]).toEqual([terminalInput, [], 0]);

    // A review that arrives later switches the tab to it.
    mounted.update({ card: card('p1', 'needs-you', { control: controlOf({ plan: planView(), review: reviewView({ computedAt: 300 }) }) }) });
    vi.runOnlyPendingTimers();
    expect(mounted.tabs().map((tab) => [textOf(tab).trim(), selected(tab)])).toEqual([['Plan', false], ['Review', true]]);
    expect(mounted.liveText()).toContain('Review ready');
    expect([fakeDocument.activeElement, mounted.hub.focus.mock.calls, focusCalls()]).toEqual([terminalInput, [], 0]);

    // What was closed stays closed until something new arrives (a changed proposedAt), however often the card renders.
    mounted.press(mounted.toggle(), 'the Scheme toggle');
    expect(mounted.pane()).toBeUndefined();
    mounted.update({ card: card('p1', 'needs-you', { control: controlOf({ plan: planView(), review: reviewView({ computedAt: 300 }) }) }) });
    expect(mounted.pane()).toBeUndefined();
    mounted.update({ card: card('p1', 'needs-you', { control: controlOf({ plan: planView({ revision: 2, proposedAt: 400 }), review: reviewView({ computedAt: 300 }) }) }) });
    expect(mounted.pane()).toBeDefined();
  });

  it('the splitter moves by keyboard', () => {
    const change = vi.fn();
    const props = { value: 600, min: 420, max: 760, onChange: change, label: 'Scheme width' };
    const vertical = mountTree(<Splitter orientation="vertical" {...props} />);
    const bar = () => vertical.find((host) => host.props.role === 'separator')!;
    expect([bar().props['aria-orientation'], Number(bar().props['aria-valuenow']), Number(bar().props['aria-valuemin']), Number(bar().props['aria-valuemax']), bar().props['aria-label'], bar().props.tabIndex])
      .toEqual(['vertical', 600, 420, 760, 'Scheme width', 0]);

    const key = (name: string, shiftKey = false) => vertical.fire(bar(), 'onKeyDown', { key: name, shiftKey });
    expect(key('ArrowLeft').prevented).toBe(true);
    key('ArrowRight');
    key('ArrowLeft', true);
    key('ArrowRight', true);
    expect(change.mock.calls).toEqual([[584], [616], [536], [664]]);

    change.mockClear();
    const horizontal = mountTree(<Splitter orientation="horizontal" {...props} />);
    const row = horizontal.find((host) => host.props.role === 'separator')!;
    horizontal.fire(row, 'onKeyDown', { key: 'ArrowUp' });
    horizontal.fire(row, 'onKeyDown', { key: 'ArrowDown' });
    horizontal.fire(row, 'onKeyDown', { key: 'ArrowUp', shiftKey: true });
    horizontal.fire(row, 'onKeyDown', { key: 'ArrowDown', shiftKey: true });
    expect([row.props['aria-orientation'], change.mock.calls]).toEqual(['horizontal', [[584], [616], [536], [664]]]);

    // It stops at the ends of its range, and Home and End go to them.
    change.mockClear();
    const pressAt = (value: number, name: string, shiftKey = false) => {
      const bar = mountTree(<Splitter orientation="vertical" {...props} value={value} />);
      bar.fire(bar.find((host) => host.props.role === 'separator')!, 'onKeyDown', { key: name, shiftKey });
    };
    pressAt(424, 'ArrowLeft');
    pressAt(756, 'ArrowRight');
    pressAt(430, 'ArrowLeft', true);
    pressAt(600, 'Home');
    pressAt(600, 'End');
    expect(change.mock.calls).toEqual([[420], [760], [420], [420], [760]]);
  });

  it("the pane's splitter grows it toward the terminal", () => {
    const view = card('p1', 'working');
    const onWidth = vi.fn();
    const beside = mountTree(<SchemePane {...paneProps(view, { tab: 'review', width: 560, onWidth })} />);
    const bar = beside.find((host) => host.props.role === 'separator')!;
    beside.fire(bar, 'onKeyDown', { key: 'ArrowLeft' });
    beside.fire(bar, 'onKeyDown', { key: 'ArrowRight' });
    const under = mountTree(<SchemePane {...paneProps(view, { tab: 'review', stacked: true, width: 300, onWidth })} />);
    const row = under.find((host) => host.props.role === 'separator')!;
    under.fire(row, 'onKeyDown', { key: 'ArrowUp' });
    under.fire(row, 'onKeyDown', { key: 'ArrowDown' });
    expect(onWidth.mock.calls).toEqual([[576], [544], [316], [284]]);
  });

  it("the pane's width starts at 44% of the body, stays between 420 and 760 and is kept per project, the height apart from it", () => {
    const view = card('p1', 'working');
    const mountOn = (root: string) => {
      const mounted = mountView(view, { root });
      mounted.press(mounted.toggle(), 'the Scheme toggle');
      return mounted;
    };
    const size = (mounted: ReturnType<typeof mountView>) => Number(mounted.separator()!.props['aria-valuenow']);

    const first = mountOn('/work/a');
    resizeBodyTo(1200);
    expect(size(first)).toBe(528);
    resizeBodyTo(2000);
    expect(size(first)).toBe(760);
    resizeBodyTo(940);
    expect(size(first)).toBe(420);

    resizeBodyTo(1200);
    first.screen.fire(first.separator()!, 'onKeyDown', { key: 'ArrowLeft' });
    expect([size(first), store.getItem('coderay.scheme.width./work/a')]).toEqual([544, '544']);
    first.screen.unmount();

    const same = mountOn('/work/a');
    resizeBodyTo(1200);
    expect(size(same)).toBe(544);
    same.screen.unmount();

    const other = mountOn('/work/b');
    resizeBodyTo(1200);
    expect(size(other)).toBe(528);

    // Under the terminal the size is a height of its own: 45% of the body, kept apart from the width.
    resizeBodyTo(900);
    expect([other.separator()!.props['aria-orientation'], size(other)]).toEqual(['horizontal', 270]);
    other.screen.fire(other.separator()!, 'onKeyDown', { key: 'ArrowUp' });
    expect([size(other), store.getItem('coderay.scheme.height./work/b'), store.getItem('coderay.scheme.width./work/b')]).toEqual([286, '286', null]);
  });

  it('the tabs have one tab stop and the arrow keys move between them', () => {
    const view = card('p1', 'needs-you', { control: controlOf({ plan: planView() }) });
    const onTab = vi.fn<(tab: SchemeTab) => void>();
    const onClose = vi.fn();
    const onPlan = mountTree(<SchemePane {...paneProps(view, { tab: 'plan', onTab, onClose })} />);
    const tabs = () => onPlan.all((host) => host.props.role === 'tab');
    expect(onPlan.find((host) => host.props.role === 'tablist')).toBeDefined();
    expect(onPlan.find((host) => host.props.role === 'tabpanel')).toBeDefined();
    expect(tabs().map((tab) => [textOf(tab).trim(), selected(tab), tab.props.tabIndex])).toEqual([['Plan', true, 0], ['Review', false, -1]]);

    onPlan.fire(tabs()[0]!, 'onKeyDown', { key: 'ArrowRight' });
    onPlan.fire(tabs()[1]!, 'onClick');
    expect(onTab.mock.calls).toEqual([['review'], ['review']]);

    onTab.mockClear();
    const onReview = mountTree(<SchemePane {...paneProps(view, { tab: 'review', onTab })} />);
    const reviewTabs = onReview.all((host) => host.props.role === 'tab');
    expect(reviewTabs.map((tab) => [selected(tab), tab.props.tabIndex])).toEqual([[false, -1], [true, 0]]);
    onReview.fire(reviewTabs[1]!, 'onKeyDown', { key: 'ArrowLeft' });
    expect(onTab.mock.calls).toEqual([['plan']]);

    onPlan.fire(onPlan.find((host) => host.tag === 'button' && host.props['aria-label'] === 'Close scheme')!, 'onClick');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stacks when the body is narrower than 940px', () => {
    const view = card('p1', 'working');
    const orientation = (props: Partial<ComponentProps<typeof SchemePane>>) => {
      const pane = mountTree(<SchemePane {...paneProps(view, props)} />);
      return pane.find((host) => host.props.role === 'separator')?.props['aria-orientation'];
    };
    expect([orientation({ stacked: false }), orientation({ stacked: true })]).toEqual(['vertical', 'horizontal']);

    const mounted = mountView(view);
    mounted.press(mounted.toggle(), 'the Scheme toggle');
    const direction = () => mounted.separator()?.props['aria-orientation'];
    resizeBodyTo(1200);
    expect(direction()).toBe('vertical');
    resizeBodyTo(939);
    expect(direction()).toBe('horizontal');
    resizeBodyTo(940);
    expect(direction()).toBe('vertical');
    mounted.screen.unmount();

    // A window below 900px stacks it whatever the body measures.
    for (const [innerWidth, expected] of [[899, 'horizontal'], [900, 'vertical']] as const) {
      (window as unknown as { innerWidth: number }).innerWidth = innerWidth;
      const narrow = mountView(view);
      narrow.press(narrow.toggle(), 'the Scheme toggle');
      resizeBodyTo(1200);
      expect([innerWidth, narrow.separator()?.props['aria-orientation']]).toEqual([innerWidth, expected]);
      narrow.screen.unmount();
    }
  });

  it('the scheme pane has an expand button that states its action, reports its pressed state and calls onExpand, and an expanded pane has no splitter', () => {
    const view = card('p1', 'working');
    const paneWith = (expanded: boolean) => {
      const onExpand = vi.fn<(expanded: boolean) => void>();
      const onClose = vi.fn();
      const screen = mountTree(<SchemePane {...paneProps(view, { expanded, onExpand, onClose })} />);
      const hosts = descendants(screen.tree);
      const expand = hosts.find((host) => host.tag === 'button' && classesOf(host).includes('scheme-expand'));
      const close = hosts.find((host) => host.props['aria-label'] === 'Close scheme');
      return { screen, hosts, expand, close, onExpand, onClose };
    };
    const split = paneWith(false);
    const full = paneWith(true);

    // The label states the action, so there is no pressed state to contradict it; the expanded look is a class.
    expect([split, full].map(({ expand }) => [expand?.props.type, expand?.props['aria-pressed'], expand?.props['aria-label'], expand?.props.title, classesOf(expand!).includes('is-max')])).toEqual([
      ['button', undefined, 'Expand scheme', 'Expand scheme', false],
      ['button', undefined, 'Restore scheme', 'Restore scheme (Esc)', true],
    ]);
    // It sits in the header, left of the close button.
    const header = split.close!.parent!;
    expect([header === split.expand!.parent, header.children.indexOf(split.expand!) < header.children.indexOf(split.close!)]).toEqual([true, true]);

    split.screen.fire(split.expand!, 'onClick');
    full.screen.fire(full.expand!, 'onClick');
    expect([split.onExpand.mock.calls, full.onExpand.mock.calls, split.onClose.mock.calls.length, full.onClose.mock.calls.length]).toEqual([[[true]], [[false]], 0, 0]);

    expect([split, full].map(({ hosts }) => hosts.some((host) => host.props.role === 'separator'))).toEqual([true, false]);
  });

  it("a double-click on the pane header's own background expands it, and on a tab, the title or a button does not, nor does it on a stopped card", () => {
    const paneWith = (view: CardView, expanded = false) => {
      const onExpand = vi.fn<(expanded: boolean) => void>();
      const screen = mountTree(<SchemePane {...paneProps(view, { expanded, onExpand })} />);
      const hosts = descendants(screen.tree);
      const head = hosts.find((host) => classesOf(host).includes('scheme-head'))!;
      const others = [
        hosts.find((host) => host.props.role === 'tab'), hosts.find((host) => host.tag === 'h2'),
        hosts.find((host) => classesOf(host).includes('scheme-expand')), hosts.find((host) => host.props['aria-label'] === 'Close scheme'),
      ];
      return { screen, head, others, onExpand };
    };

    const running = paneWith(card('p1', 'working'));
    for (const host of running.others) running.screen.fire(host!, 'onDoubleClick');
    expect(running.onExpand).not.toHaveBeenCalled();
    const expandHost = running.others[2]!;
    expect(refOf(expandHost), 'the expand button keeps its node in a ref').toBeDefined();
    const focused = refOf(expandHost)!.focus.mock.calls.length;
    running.screen.fire(running.head, 'onDoubleClick');
    expect(running.onExpand.mock.calls).toEqual([[true]]);
    // The mouse leaves the focus on nothing: the button the pane now shows as Restore takes it, so Esc and Enter have somewhere to start.
    vi.runOnlyPendingTimers();
    expect(refOf(expandHost)!.focus.mock.calls.length - focused).toBe(1);

    const full = paneWith(card('p1', 'working'), true);
    full.screen.fire(full.head, 'onDoubleClick');
    expect(full.onExpand.mock.calls).toEqual([[false]]);

    const stopped = paneWith(card('d1', 'stopped', { engineSessionId: 'sess-1' }));
    stopped.screen.fire(stopped.head, 'onDoubleClick');
    expect(stopped.onExpand).not.toHaveBeenCalled();
  });

  it("the plan's and review's scroll containers are focusable by click (tabIndex -1) so the keyboard scrolls them", () => {
    const view = card('p1', 'needs-you', { control: controlOf({ plan: planView(), review: reviewView() }) });
    for (const tab of ['plan', 'review'] as const) {
      const pane = mountTree(<SchemePane {...paneProps(view, { tab })} />);
      // A click on blank content focuses the nearest focusable ancestor; with the pane the only one, PageDown and the arrows go nowhere.
      const scrollers = pane.all((host) => classesOf(host).includes('pscheme-scroll') || classesOf(host).includes('scheme-body'));
      expect([tab, scrollers.map((host) => classesOf(host).filter((name) => name === 'pscheme-scroll' || name === 'scheme-body')[0]), scrollers.map((host) => host.props.tabIndex)]).toEqual([
        tab, ['scheme-body', 'pscheme-scroll'], [-1, -1],
      ]);
    }
  });

  describe('filling the screen', () => {
    function expand(mounted: ReturnType<typeof mountView>) {
      expect(mounted.expandButton(), 'the pane has an Expand scheme button').toBeDefined();
      mounted.press(mounted.expandButton(), 'the Expand scheme button');
    }
    const memory = (mounted: ReturnType<typeof mountView>) => mounted.onScheme.mock.calls.at(-1)![0];

    it('expanding the scheme hides the terminal without removing it, does not refit it while hidden, and restoring refits it once and focuses it', () => {
      const mounted = mountView(card('p1', 'working'));
      mounted.press(mounted.toggle(), 'the Scheme toggle');
      expect([mounted.maximised(), mounted.terminal() !== undefined]).toEqual([false, true]);
      mounted.hub.fit.mockClear();
      mounted.hub.focus.mockClear();

      expand(mounted);
      expect([mounted.maximised(), mounted.terminal() !== undefined, mounted.separator(), mounted.expandButton()!.props['aria-label']]).toEqual([true, true, undefined, 'Restore scheme']);
      expect(memory(mounted)).toMatchObject({ open: true, expanded: true });
      expect(mounted.liveText()).toContain('Scheme fills the screen');
      // The hidden terminal measures nothing: its observer must not turn that into a size. The keyboard stays on the button that was pressed.
      resizeBodyTo(0);
      vi.advanceTimersByTime(SETTLE_MS);
      expect([mounted.hub.fit.mock.calls, mounted.hub.focus.mock.calls]).toEqual([[], []]);

      mounted.press(mounted.expandButton(), 'the Restore scheme button');
      expect([mounted.maximised(), mounted.separator() !== undefined, mounted.expandButton()!.props['aria-label']]).toEqual([false, true, 'Expand scheme']);
      expect([mounted.hub.fit.mock.calls, mounted.hub.focus.mock.calls.map(([id]) => id).includes('p1')]).toEqual([[['p1']], true]);
      expect(memory(mounted)).toMatchObject({ open: true, expanded: false });
      expect(mounted.liveText()).toContain('Terminal shown');
    });

    it('Esc on the expanded pane itself restores the terminal instead of leaving the session', () => {
      const mounted = mountView(card('p1', 'working'));
      mounted.press(mounted.toggle(), 'the Scheme toggle');
      expand(mounted);
      mounted.hub.focus.mockClear();

      // A click on blank content has to land on the pane, or the key goes to the layers above.
      expect(mounted.pane()!.props.tabIndex).toBe(-1);
      mounted.screen.fire(mounted.pane()!, 'onKeyDown', { key: 'Escape' });
      expect([mounted.maximised(), mounted.pane() !== undefined, mounted.hub.focus.mock.calls.map(([id]) => id).includes('p1')]).toEqual([false, true, true]);
      expect([mounted.outerKeys.mock.calls.length, mounted.onBack.mock.calls.length]).toEqual([0, 0]);
    });

    it('a restart or account switch while the scheme is expanded sends the last real terminal size', () => {
      const accounts: EngineAccountsView[] = [{ engine: 'claude', activeId: null, accounts: [{ id: 'a1', email: 'ann@x.test', createdAt: 1 }] }];
      const mounted = mountView(card('p1', 'idle'), { accounts });
      mounted.press(mounted.toggle(), 'the Scheme toggle');
      // Shown, the terminal's host measures 900 x 480: 120 columns and 20 rows.
      const host = observedNode('bsess-host')!;
      host.clientWidth = 900;
      host.clientHeight = 480;
      resizeBodyTo(900);
      expand(mounted);
      // Hidden, it measures nothing.
      host.clientWidth = 0;
      host.clientHeight = 0;
      const items = () => mounted.screen.all((entry) => String(entry.props.role).startsWith('menuitem'));
      const menus = () => mounted.screen.all((entry) => entry.props['aria-haspopup'] === 'menu');

      mounted.screen.fire(menus().find((entry) => textOf(entry).includes('Session p1'))!, 'onClick');
      mounted.screen.fire(items().find((entry) => textOf(entry) === 'Restart')!, 'onClick');
      expect(mounted.onRestart.mock.calls.at(-1)).toEqual(['p1', { cols: 120, rows: 20 }]);

      mounted.screen.fire(menus().find((entry) => !textOf(entry).includes('Session p1'))!, 'onClick');
      mounted.screen.fire(items().find((entry) => textOf(entry).includes('ann@x.test'))!, 'onClick');
      expect(mounted.sent().at(-1)).toMatchObject({ type: 'board.session.switch-account', cardId: 'p1', accountId: 'a1', cols: 120, rows: 20 });
    });

    it("a session that opens expanded focuses the pane's selected tab", () => {
      const tab = { focus: vi.fn() };
      const mounted = mountView(card('p1', 'working'), {
        scheme: { open: true, expanded: true, tab: 'review', plan: null, review: null },
        prepare: () => observedNode('bsess-body')!.querySelector.mockImplementation((selector: string) => (/role="tab"/.test(selector) ? tab : null)),
      });
      // The terminal is hidden and cannot take the keyboard; without a focus of its own the pane leaves it on the page behind.
      expect([mounted.maximised(), tab.focus.mock.calls.length]).toEqual([true, 1]);
    });

    it('a session that opens with its scheme expanded does not fit the hidden terminal until it is restored', () => {
      const mounted = mountView(card('p1', 'working'), { scheme: { open: true, expanded: true, tab: 'review', plan: null, review: null } });
      expect([mounted.maximised(), mounted.terminal() !== undefined, mounted.hub.fit.mock.calls]).toEqual([true, true, []]);

      mounted.press(mounted.expandButton(), 'the Restore scheme button');
      expect([mounted.maximised(), mounted.hub.fit.mock.calls]).toEqual([false, [['p1']]]);
    });

    it('Escape in an expanded scheme restores the terminal and focuses it, and closing the pane leaves it not expanded when it opens again', () => {
      const mounted = mountView(card('p1', 'working'));
      mounted.press(mounted.toggle(), 'the Scheme toggle');
      expand(mounted);
      expect(mounted.maximised()).toBe(true);
      mounted.hub.focus.mockClear();

      mounted.screen.fire(mounted.tabs()[0]!, 'onKeyDown', { key: 'Escape' });
      expect([mounted.maximised(), mounted.pane() !== undefined, mounted.hub.focus.mock.calls.map(([id]) => id).includes('p1')]).toEqual([false, true, true]);
      expect([mounted.outerKeys.mock.calls.length, mounted.onBack.mock.calls.length, memory(mounted).expanded]).toEqual([0, 0, false]);

      expand(mounted);
      mounted.press(mounted.closeButton(), 'the Close scheme button');
      expect([mounted.pane(), mounted.maximised()]).toEqual([undefined, false]);
      mounted.press(mounted.toggle(), 'the Scheme toggle');
      expect([mounted.pane() !== undefined, mounted.maximised(), classesOf(mounted.expandButton()!).includes('is-max'), memory(mounted)]).toEqual([
        true, false, false, expect.objectContaining({ open: true, expanded: false }),
      ]);
    });

    it("a card that stops while the scheme is expanded goes back to the split so the Resume bar shows, and a stopped card's expand button is disabled", () => {
      const mounted = mountView(card('p1', 'working', { engineSessionId: 'sess-1' }));
      mounted.press(mounted.toggle(), 'the Scheme toggle');
      expand(mounted);
      expect(mounted.maximised()).toBe(true);

      mounted.update({ card: card('p1', 'stopped', { engineSessionId: 'sess-1' }) });
      vi.advanceTimersByTime(SETTLE_MS);
      expect([mounted.maximised(), mounted.pane() !== undefined, mounted.button('Resume') !== undefined]).toEqual([false, true, true]);
      expect(memory(mounted)).toMatchObject({ open: true, expanded: false });

      for (const view of [card('d1', 'stopped', { engineSessionId: 'sess-1' }), card('f1', 'failed', { failure: 'Error: not signed in' })]) {
        const stopped = mountView(view);
        stopped.press(stopped.toggle(), 'the Scheme toggle');
        const button = stopped.expandButton();
        expect([view.status, button?.props.disabled, button?.props.title]).toEqual([view.status, true, 'Resume the session to use the full screen']);
        stopped.screen.unmount();
      }
    });
  });

  describe('map tabs', () => {
    const full: MapSnapshot = { ...demoSnapshot(), overview: { ...overview, groups: [group] }, c4: c4Of([container]) };
    const part = { path: 'src/api/a.ts', role: 'entry', kind: 'change' as const, closest: null, alreadyExists: true, why: null };

    /** The pane on its own, read through the markers the stand-ins leave. */
    function paneOn(view: CardView, props: Partial<ComponentProps<typeof SchemePane>>) {
      const screen = mountTree(<SchemePane {...paneProps(view, props)} />);
      const viewOf = (name: string) => screen.find((host) => host.props['data-view'] === name);
      const marked = (marker: string) => screen.all((host) => host.props[marker] !== undefined).length;
      const inside = (host: Host | undefined, marker: string) => {
        for (let node = host?.parent ?? null; node; node = node.parent) if (node.props[marker] !== undefined) return true;
        return false;
      };
      // The box the stylesheet fills the body with and keeps the Overview toolbar at the top edge of.
      const boxed = (host: Host | undefined) => {
        for (let node = host?.parent ?? null; node; node = node.parent) if (classesOf(node).includes('scheme-map')) return true;
        return false;
      };
      return { screen, viewOf, marked, inside, boxed };
    }

    it('shows Overview and C4 only with data, each map in one ReactFlowProvider', () => {
      const view = card('p1', 'working');
      const labels = (snapshot: MapSnapshot | null) => paneOn(view, { tab: 'review', snapshot }).screen.all((host) => host.props.role === 'tab').map((tab) => textOf(tab).trim());
      expect([labels(null), labels(demoSnapshot()), labels(full), labels({ ...demoSnapshot(), overview, c4: c4Of([]) })])
        .toEqual([['Review'], ['Review'], ['Review', 'Overview', 'C4'], ['Review', 'Overview']]);

      // Overview is the overview itself once it has groups; its rebuild asks the core.
      const send = vi.fn<(message: ClientMessage) => boolean>(() => true);
      const onOpenSettings = vi.fn();
      const drawn = paneOn(view, { tab: 'overview', snapshot: full, send, backgroundAi: off, onOpenSettings });
      expect([drawn.viewOf('overview') !== undefined, drawn.viewOf('pending'), drawn.viewOf('c4'), drawn.marked('data-flow'), drawn.inside(drawn.viewOf('overview'), 'data-flow'), drawn.marked('data-overlay')])
        .toEqual([true, undefined, undefined, 1, true, 0]);
      expect(drawn.boxed(drawn.viewOf('overview'))).toBe(true);
      const given = seen.overview.at(-1)!;
      expect([given.snapshot, given.overview]).toEqual([full, full.overview]);
      expect(given.snapshot).toBe(full);
      (given.onRebuild as () => void)();
      expect(send.mock.calls).toEqual([[{ type: 'map.overview' }]]);

      // Without groups it is the pending card, with the background AI and the settings of the pane.
      send.mockClear();
      const waiting = paneOn(view, { tab: 'overview', snapshot: { ...demoSnapshot(), overview, c4: c4Of([container]) }, send, backgroundAi: off, onOpenSettings });
      expect([waiting.viewOf('pending') !== undefined, waiting.viewOf('overview'), waiting.marked('data-overlay')]).toEqual([true, undefined, 0]);
      expect(waiting.boxed(waiting.viewOf('pending'))).toBe(true);
      const asked = seen.pending.at(-1)!;
      expect([asked.overview, asked.backgroundAi]).toEqual([overview, off]);
      (asked.onRebuild as () => void)();
      (asked.onOpenSettings as () => void)();
      expect([send.mock.calls, onOpenSettings.mock.calls.length]).toEqual([[[{ type: 'map.overview' }]], 1]);

      // C4 draws the container model of the snapshot.
      const containers = paneOn(view, { tab: 'c4', snapshot: full });
      expect([containers.viewOf('c4') !== undefined, containers.viewOf('overview'), containers.viewOf('pending'), containers.marked('data-flow'), containers.inside(containers.viewOf('c4'), 'data-flow')])
        .toEqual([true, undefined, undefined, 1, true]);
      expect(containers.boxed(containers.viewOf('c4'))).toBe(true);
      const modeled = seen.c4.at(-1)!;
      expect([modeled.snapshot, modeled.model]).toEqual([full, full.c4]);
      expect(modeled.model).toBe(full.c4);
    });

    it('C4 gets the plan overlay of the card', () => {
      const overlayOn = (control: CardControl) => {
        seen.overlays.length = 0;
        const shown = paneOn(card('p1', 'needs-you', { control }), { tab: 'c4', snapshot: full });
        const inside = shown.inside(shown.viewOf('c4'), 'data-overlay');
        const value = seen.overlays.at(-1) as PlanOverlay | undefined;
        return { inside, marked: [...(value?.marks.components.keys() ?? [])], dimOthers: value?.dimOthers };
      };
      // The plan the card waits on marks the component it changes and dims the rest; an approved one marks without dimming;
      // no plan, or a superseded one, marks nothing.
      expect([
        overlayOn(controlOf({ plan: planView({ parts: [part] }) })),
        overlayOn(controlOf({ plan: planView({ parts: [part], status: 'approved', decidedAt: 150 }) })),
        overlayOn(EMPTY_CONTROL),
        overlayOn(controlOf({ plan: planView({ parts: [part], status: 'superseded' }) })),
      ]).toEqual([
        { inside: true, marked: ['folder:src/api'], dimOthers: true },
        { inside: true, marked: ['folder:src/api'], dimOthers: false },
        { inside: true, marked: [], dimOthers: false },
        { inside: true, marked: [], dimOthers: false },
      ]);
    });

    it('C4 is told when a splitter drag is on, and the pane leaves the refit to C4View', () => {
      const shown = paneOn(card('p1', 'working'), { tab: 'c4', snapshot: full });
      vi.advanceTimersByTime(SETTLE_MS);
      const dragging = () => (seen.c4.at(-1)!.dragging as { current: boolean }).current;
      const bar = () => shown.screen.find((host) => host.props.role === 'separator')!;
      const pointer = (name: string, clientX: number) => shown.screen.fire(bar(), name, { button: 0, pointerId: 1, clientX, clientY: 300 });
      expect(dragging()).toBe(false);

      pointer('onPointerDown', 700);
      expect(dragging()).toBe(true);
      pointer('onPointerMove', 660);
      resizeBodyTo(640);
      vi.advanceTimersByTime(SETTLE_MS);
      pointer('onPointerUp', 660);
      expect(dragging()).toBe(false);
      resizeBodyTo(720);
      vi.advanceTimersByTime(SETTLE_MS);
      expect(seen.fit).not.toHaveBeenCalled();
    });

    it('Esc in a map tab lets the map clear its selection first, and hands the keyboard to the terminal when it holds none', () => {
      const view = card('p1', 'working');
      for (const [tab, shownView] of [['c4', seen.c4], ['overview', seen.overview]] as const) {
        const outer = vi.fn();
        const hub = { attach: vi.fn(), fit: vi.fn(), focus: vi.fn() };
        const screen = mountTree(<div onKeyDown={outer}><SchemePane {...paneProps(view, { tab, snapshot: full, hub: hub as unknown as TerminalHub })} /></div>);
        const escape = () => screen.fire(screen.all((host) => host.props.role === 'tab')[0]!, 'onKeyDown', { key: 'Escape' });
        const report = (held: boolean) => {
          (shownView.at(-1)!.onSelectionChange as (held: boolean) => void)(held);
          void screen.tree;
        };

        // Nothing held: the first Esc is the terminal's, as in any tab.
        escape();
        expect([tab, hub.focus.mock.calls, outer.mock.calls.length]).toEqual([tab, [['p1']], 0]);

        // A selection held: Esc goes on to the map, which clears it, and the pane keeps the keyboard.
        hub.focus.mockClear();
        report(true);
        expect([tab, escape().prevented, hub.focus.mock.calls, outer.mock.calls.length]).toEqual([tab, false, [], 1]);

        // Cleared: the next Esc hands the keyboard back.
        report(false);
        escape();
        expect([tab, hub.focus.mock.calls]).toEqual([tab, [['p1']]]);
      }

      // A selection left behind on a map tab does not hold Esc in another tab.
      const hub = { attach: vi.fn(), fit: vi.fn(), focus: vi.fn() };
      let setTab: (tab: SchemeTab) => void = () => undefined;
      function Switching() {
        const [tab, set] = useState<SchemeTab>('c4');
        setTab = set;
        return <SchemePane {...paneProps(view, { tab, snapshot: full, hub: hub as unknown as TerminalHub })} />;
      }
      const screen = mountTree(<Switching />);
      (seen.c4.at(-1)!.onSelectionChange as (held: boolean) => void)(true);
      setTab('review');
      screen.fire(screen.all((host) => host.props.role === 'tab')[0]!, 'onKeyDown', { key: 'Escape' });
      expect(hub.focus.mock.calls).toEqual([['p1']]);
    });
  });
});
