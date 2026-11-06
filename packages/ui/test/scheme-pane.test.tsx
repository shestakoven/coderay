import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { EMPTY_CONTROL } from '@ide/protocol';
import type { BackgroundAiStatus, C4Container, C4Model, CardControl, CardPlanView, CardReviewView, CardView, ClientMessage, MapOverview, MapSnapshot } from '@ide/protocol';
import { SessionView } from '../src/board/SessionView';
import { availableTabs, SchemePane, showsToggle, type SchemeTab } from '../src/scheme/SchemePane';
import { Splitter } from '../src/scheme/Splitter';
import type { TerminalHub } from '../src/terminal/terminal-hub';
import { card } from './board-fixtures';
import { mountTree, textOf, type Host } from './fake-tree';
import { memoryStorage } from './memory-storage';
import { demoSnapshot } from './snapshot';

// No DOM here, so the view's host elements are read and driven directly. Contract the view keeps for that: only hooks from 'react', no portal;
// the pane is an <aside> with class "scheme" inside div.bsess-body; the toggle is a <button> whose text is exactly "Scheme" with aria-pressed;
// the tabs are role="tab" inside role="tablist" next to a role="tabpanel"; the close button has aria-label "Close scheme"; the splitter is role="separator".
// The width of the body comes from a ResizeObserver on it (entry.contentRect.width, or the element's clientWidth) or a window resize, read once
// the body's ref is set; the first effects of a component run before refs are filled, so the observer is set up by an effect that runs again
// when the pane opens, or by a callback ref.
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const noop = () => undefined;
class FakeNode {}

type Listener = (event: unknown) => void;
const resizeListeners = new Set<Listener>();
const fakeDocument = { activeElement: null as unknown, addEventListener: noop, removeEventListener: noop };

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
  resizeListeners.clear();
  FakeResizeObserver.live.clear();
  fakeDocument.activeElement = null;
  const storage = memoryStorage();
  vi.stubGlobal('window', {
    addEventListener: (type: string, listener: Listener) => void (type === 'resize' && resizeListeners.add(listener)),
    removeEventListener: (type: string, listener: Listener) => void (type === 'resize' && resizeListeners.delete(listener)),
    requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(0), 0),
    cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (handle: number) => clearTimeout(handle),
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: storage,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('localStorage', storage);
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
const c4Of = (containers: C4Container[]): C4Model => ({ containers, externals: [], links: [], tooling: [], warnings: [] });

const ready: BackgroundAiStatus = { state: 'ready', engine: 'claude', modelId: 'haiku', note: null };

const classesOf = (host: Host): string[] => String(host.props.className ?? '').split(' ');
const selected = (host: Host): boolean => String(host.props['aria-selected']) === 'true';
/** The element a ref holds: the test's stand-in DOM node, whose focus() is a spy. */
const refOf = (host: Host) => (host.props.ref as { current: { focus: ReturnType<typeof vi.fn> } } | undefined)?.current;

const paneProps = (view: CardView, overrides: Partial<ComponentProps<typeof SchemePane>> = {}): ComponentProps<typeof SchemePane> => ({
  card: view, tab: 'plan', onTab: vi.fn(), onClose: vi.fn(), width: 560, onWidth: vi.fn(), stacked: false, snapshot: null, send: vi.fn(() => true), results: new Map(), drafts: [],
  onDrafts: vi.fn(), hub: { attach: vi.fn(), fit: vi.fn(), focus: vi.fn() } as unknown as TerminalHub, backgroundAi: ready, onOpenSettings: vi.fn(), ...overrides,
});

function mountView(initial: CardView, extras: { snapshot?: MapSnapshot | null } = {}) {
  const state = { card: initial, snapshot: extras.snapshot ?? null };
  const hub = { attach: vi.fn((_id: string, _host: unknown) => true), fit: vi.fn(), focus: vi.fn() };
  const send = vi.fn<(message: ClientMessage) => boolean>(() => true);
  const onBack = vi.fn();
  // Stands for the layers above the session view (the board's Esc handler): whatever the pane does not stop reaches it.
  const outerKeys = vi.fn();
  const results = new Map<string, { error: string | null }>();
  function Harness() {
    return (
      <div onKeyDown={outerKeys}>
        <SessionView
          card={state.card} hub={hub as unknown as TerminalHub} visible send={send} sendAny={send} onBack={onBack} permissionLabel="Use the CLI's own settings"
          snapshot={state.snapshot} projectName="demo" results={results} drafts={[]} onDrafts={vi.fn()} backgroundAi={ready} onOpenSettings={vi.fn()}
        />
      </div>
    );
  }
  const screen = mountTree(<Harness />);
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
  const liveText = () => screen.all((host) => host.props['aria-live'] === 'polite').map(textOf).join('|');
  const sent = () => send.mock.calls.map(([message]) => message);
  const press = (host: Host | undefined, what: string) => {
    if (!host) throw new Error(`${what} is missing`);
    screen.fire(host, 'onClick');
    vi.advanceTimersByTime(300);
  };
  return { screen, hub, send, onBack, outerKeys, update, button, toggle, pressed, pane, tabs, separator, closeButton, liveText, sent, press };
}

describe('scheme pane', () => {
  it('availableTabs follows the content', () => {
    const withPlan = controlOf({ plan: planView() });
    const full = { ...demoSnapshot(), overview, c4: c4Of([container]) };

    expect(availableTabs(EMPTY_CONTROL, null)).toEqual(['review']);
    expect(availableTabs(controlOf({ review: reviewView() }), null)).toEqual(['review']);
    expect(availableTabs(withPlan, null)).toEqual(['plan', 'review']);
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
  });

  it('close returns focus to the terminal', () => {
    const mounted = mountView(card('p1', 'working'));
    mounted.press(mounted.toggle(), 'the Scheme toggle');
    mounted.hub.focus.mockClear();

    mounted.press(mounted.closeButton(), 'the Close scheme button');
    expect(mounted.hub.focus).toHaveBeenCalledWith('p1');
    expect([mounted.pane(), mounted.pressed()]).toEqual([undefined, 'false']);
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

    // Outside the pane the same key still reaches the layers above.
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

    // The bar belongs to the card, not to the pane: it is there with the pane closed, and Connect types /mcp into claude.
    const mounted = mountView(card('p1', 'working', { control: controlOf({ mcpConnected: false }) }));
    expect(mounted.pane()).toBeUndefined();
    mounted.press(mounted.button('Connect'), 'the Connect button');
    expect(mounted.sent()).toEqual([{ type: 'terminal.input', id: 'p1', data: expect.stringMatching(/^\/mcp/) }]);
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
  });
});
