import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_CONTROL, MAX_DRAWN_PARTS, MAX_REVIEW_FILES } from '@ide/protocol';
import type { BackgroundAiStatus, CardReviewView, CardStatus, ClientMessage, FileDiff, PlanLinkView, ReviewFileKind, ReviewFileView } from '@ide/protocol';
import { SchemePane, type SchemeResult } from '../src/scheme/SchemePane';
import type { LaidOut } from '../src/scheme/scheme-layout';
import type { TerminalHub } from '../src/terminal/terminal-hub';
import { card } from './board-fixtures';
import { descendants, mountTree, textOf, type Host } from './fake-tree';

// No DOM here: the review tab is read and driven through the pane, which is how the board mounts it. Contract the tab keeps for that: only hooks from
// 'react' (useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback, useId), no portal; parts are <button>s labelled "<path>, <status line>"
// (the grouped tests part "<N> test files, <status line>"); a selected part has aria-pressed; a part's class list names its kind (plain, off, skip,
// unreported, more); the legend is a list labelled "Legend"; the "Ask why" button of a worth-a-look row sits in the same element as the file name and
// reads "Ask why", or "Asked" once answered; a button that waits for the core has aria-busy and a spinner element whose class contains "spin"; the
// Send back note field is a <textarea placeholder="What should change?"> that claims its own Esc (stopPropagation, so the pane's Esc, which returns to
// the terminal, does not run), and the bar's Send back button sends what is typed in the open field; the diff is the existing DiffView (stood in for
// here) inside an element with an onKeyDown for Esc, next to a Back button that has autoFocus; the layout comes from layoutScheme (mocked here, so no
// worker is needed).
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const layout = vi.hoisted(() => ({ layoutScheme: vi.fn(), layoutReview: vi.fn() }));
vi.mock('../src/scheme/scheme-layout', () => ({ layoutScheme: layout.layoutScheme, layoutReview: layout.layoutReview, PART_SIZE: { width: 232, height: 72 } }));

const diffView = vi.hoisted(() => ({ calls: [] as { path: string; diff: unknown }[] }));
vi.mock('../src/history/DiffView', () => ({
  DiffView: (props: { path: string; diff: unknown }) => {
    diffView.calls.push(props);
    return <div data-testid="diff-view" data-path={props.path}>diff</div>;
  },
}));

const noop = () => undefined;
class FakeNode {}
class FakeResizeObserver {
  observe = noop;
  unobserve = noop;
  disconnect = noop;
}

const NOW = new Date('2026-11-06T12:00:00Z').getTime();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubGlobal('window', {
    addEventListener: noop,
    removeEventListener: noop,
    requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(0), 0),
    cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (handle: number) => clearTimeout(handle),
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('document', { activeElement: null, addEventListener: noop, removeEventListener: noop });
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  diffView.calls.length = 0;
  layout.layoutScheme.mockReset();
  layout.layoutReview.mockReset();
  laidBy((paths, links) => Promise.resolve(grid(paths, links)));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A row of parts, a link between each linked pair that is on the screen. */
function grid(paths: string[], links: { from: string; to: string }[], partWidth = 232): LaidOut {
  const parts = paths.map((path, index) => ({ path, x: index * 280, y: 0 }));
  const at = (path: string) => parts.find((entry) => entry.path === path);
  return {
    parts,
    links: links.flatMap(({ from, to }) => {
      const start = at(from);
      const end = at(to);
      return start && end ? [{ from, to, points: [{ x: start.x + 232, y: 36 }, { x: end.x, y: 36 }] }] : [];
    }),
    width: paths.length * 280,
    height: 72,
    partWidth,
  };
}

type Link = { from: string; to: string };

/**
 * Both layout entry points give what `make` makes. The review's own layout answers at once, with a plain grid, when nothing is linked, as the real
 * one does, so only a review with links waits for it.
 */
function laidBy(make: (paths: string[], links: Link[], fit?: number) => Promise<LaidOut>) {
  layout.layoutScheme.mockImplementation(make);
  layout.layoutReview.mockImplementation((paths: string[], links: Link[], fit?: number) => (links.length === 0 ? grid(paths, links) : make(paths, links, fit)));
}

const CORE = 'packages/core/src/accounts';
const CLAUDE_LOGIN = `${CORE}/claude-login.ts`;
const ACCOUNT_LOGIN = `${CORE}/account-login.ts`;
const SETTINGS = 'packages/protocol/src/settings.ts';
const SECTION = 'packages/ui/src/settings/AccountsSection.tsx';
const ONBOARDING = 'packages/ui/src/onboarding/Onboarding.tsx';
const TESTS = ['packages/core/test/claude-login.test.ts', 'packages/core/test/account-login.test.ts', 'packages/ui/test/accounts-section.test.tsx', 'packages/ui/test/onboarding.test.tsx'];

const file = (path: string, kind: ReviewFileKind, added: number, removed = 0, extra: Partial<ReviewFileView> = {}): ReviewFileView => ({
  path, op: '~', added, removed, binary: false, tooLarge: false, kind, alsoChangedBy: null, ...extra,
});
const link = (from: string, to: string, source: PlanLinkView['source'] = 'code'): PlanLinkView => ({ from, to, source, label: null });

// The files of mockup A3 in the order the core sends them (off-plan, unreported, as-planned, no-plan, reported-unchanged, not-changed): one off the
// plan, three as planned, four tests, one planned file that did not change.
const FILES: ReviewFileView[] = [
  file(SETTINGS, 'off-plan', 1),
  file(CLAUDE_LOGIN, 'as-planned', 13, 3),
  file(ACCOUNT_LOGIN, 'as-planned', 4, 2),
  file(SECTION, 'as-planned', 3),
  ...TESTS.map((path, index) => file(path, 'as-planned', [20, 10, 8, 10][index]!)),
  file(ONBOARDING, 'not-changed', 0),
];

const SUMMARY = 'Sign-in errors now reach the settings page\nThe login helpers report the real error and the accounts section shows it.';
const BEFORE = new Date('2026-11-06T09:41:00Z').getTime();
const AFTER = new Date('2026-11-06T10:05:00Z').getTime();
const EARLIER_DAY = BEFORE - 24 * 3_600_000;

const reviewOf = (overrides: Partial<CardReviewView> = {}): CardReviewView => ({
  id: 'review-1', source: 'agent', summary: SUMMARY, files: FILES, links: [link(CLAUDE_LOGIN, ACCOUNT_LOGIN), link(ACCOUNT_LOGIN, SETTINGS)], planId: 'plan-1',
  status: 'pending', spanFrom: NOW - 3_600_000, computedAt: NOW - 120_000, decidedAt: null, worktreeOutside: false, gitless: false, ...overrides,
});

const ready: BackgroundAiStatus = { state: 'ready', engine: 'claude', modelId: 'haiku', note: null };
const DIFF: FileDiff = { binary: false, truncated: false, missing: false, added: 1, removed: 0, hunks: [] };

const classesOf = (host: Host): string[] => String(host.props.className ?? '').split(' ');
const isDisabled = (host: Host): boolean => host.props.disabled === true || String(host.props['aria-disabled']) === 'true';
const isBusy = (host: Host): boolean => String(host.props['aria-busy']) === 'true';
const labelOf = (host: Host): string => String(host.props['aria-label'] ?? '');
const hasSpinner = (host: Host): boolean => descendants(host).some((child) => classesOf(child).some((name) => /spin/.test(name)));
const isAsk = (host: Host): boolean => host.tag === 'button' && /^Ask(ed| why)$/.test(textOf(host).trim());

/**
 * Stands in for the DOM node the pane keeps for a part (through its ref), so a test sees the focus the pane gives it. Set it right before the
 * diff opens: the node a ref holds is replaced each time the part is drawn, and a part under a diff is not drawn.
 */
const probeOf = (host: Host): { focus: ReturnType<typeof vi.fn> } => {
  const probe = { focus: vi.fn() };
  const ref = host.props.ref;
  if (typeof ref === 'function') ref(probe);
  else (ref as { current: unknown }).current = probe;
  return probe;
};

interface Options {
  status?: CardStatus;
  filesChanged?: number | null;
  expanded?: boolean;
}

async function open(review: CardReviewView, options: Options = {}) {
  const state = {
    card: card('c1', options.status ?? 'needs-you', { control: { ...EMPTY_CONTROL, review, filesChanged: options.filesChanged ?? null } }),
    results: new Map<string, SchemeResult>() as ReadonlyMap<string, SchemeResult>,
  };
  const send = vi.fn<(message: ClientMessage) => boolean>(() => true);
  const hub = { attach: vi.fn(), fit: vi.fn(), focus: vi.fn() };
  const onExpand = vi.fn<(expanded: boolean) => void>();
  // Stands for the board above the pane: it keeps the card and the results of the core and hands them back down.
  function Board() {
    return (
      <SchemePane
        card={state.card} tab="review" onTab={noop} onClose={noop} expanded={options.expanded ?? false} onExpand={onExpand} width={560} onWidth={noop} stacked={false} snapshot={null} send={send} results={state.results}
        drafts={[]} onDrafts={noop} hub={hub as unknown as TerminalHub} backgroundAi={ready} onOpenSettings={noop}
      />
    );
  }
  const screen = mountTree(<Board />);
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    void screen.tree;
  };
  await settle();

  const buttons = () => screen.all((host) => host.tag === 'button');
  const button = (label: string) => buttons().find((host) => textOf(host).trim() === label);
  const partButton = (path: string) => buttons().find((host) => labelOf(host).startsWith(`${path}, `));
  const field = (placeholder: string) => screen.all((host) => host.tag === 'textarea' || host.tag === 'input').find((host) => host.props.placeholder === placeholder || labelOf(host) === placeholder);
  const sendBackField = () => field('What should change?');
  const paneText = () => textOf(screen.tree);
  const heading = () => screen.find((host) => host.tag === 'h2');
  const legend = () => screen.find((host) => labelOf(host) === 'Legend');
  const sent = () => send.mock.calls.map(([message]) => message);
  const answers = () => sent().filter((message) => message.type === 'board.review.answer');
  const diffs = () => sent().filter((message) => message.type === 'board.review.diff');
  const refreshes = () => sent().filter((message) => message.type === 'board.review.refresh');
  /** The row of a worth-a-look entry: the smallest element that holds the file's name and exactly one Ask why button. */
  const rowOf = (path: string) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return screen.all((host) => host.tag !== 'button' && textOf(host).includes(name) && descendants(host).filter(isAsk).length === 1).sort((a, b) => textOf(a).length - textOf(b).length)[0];
  };
  const askOf = (path: string) => {
    const row = rowOf(path);
    return row === undefined ? undefined : descendants(row).find(isAsk);
  };
  const diffHost = () => screen.find((host) => host.props['data-testid'] === 'diff-view');
  const back = () => buttons().find((host) => /^‹?\s*Back$/.test(textOf(host).trim()));
  const click = (host: Host | undefined, what: string) => {
    if (host === undefined) throw new Error(`${what} is missing`);
    screen.fire(host, 'onClick');
    void screen.tree;
  };
  const type = (host: Host | undefined, text: string, what: string) => {
    if (host === undefined) throw new Error(`${what} is missing`);
    screen.type(host, text);
  };
  const press = (host: Host | undefined, what: string, init: Record<string, unknown>) => {
    if (host === undefined) throw new Error(`${what} is missing`);
    const outcome = screen.fire(host, 'onKeyDown', init);
    void screen.tree;
    return outcome;
  };
  const update = (next: Partial<typeof state>) => {
    Object.assign(state, next);
    void screen.tree;
  };
  /** The board changes the review on the card: the core decided, or counted again. */
  const decide = (overrides: Partial<CardReviewView>, status: CardStatus = 'working') => {
    update({ card: card('c1', status, { control: { ...EMPTY_CONTROL, review: { ...review, ...overrides }, filesChanged: options.filesChanged ?? null } }) });
  };
  const result = (requestId: string, outcome: SchemeResult) => {
    update({ results: new Map(state.results).set(requestId, outcome) });
  };
  const idOf = (message: ClientMessage | undefined): string => (message as { requestId: string }).requestId;
  return {
    screen, send, hub, onExpand, state, settle, buttons, button, partButton, field, sendBackField, paneText, heading, legend, sent, answers, diffs, refreshes, rowOf, askOf, diffHost, back, click,
    type, press, update, decide, result, idOf,
  };
}

describe('review scheme', () => {
  it('while expanded, the terminal hint is a button that shows the terminal, and Ask why shows it after sending', async () => {
    const hintOf = (view: Awaited<ReturnType<typeof open>>) => view.buttons().find((host) => textOf(host).includes('answer in the terminal'));
    // Beside the terminal the hint is a plain line, and the agent's answer to Ask why appears there.
    const split = await open(reviewOf());
    expect([hintOf(split), split.paneText().includes('or answer in the terminal')]).toEqual([undefined, true]);
    split.click(split.askOf(SETTINGS), 'the Ask why button of settings.ts');
    split.result(split.idOf(split.answers()[0]), { error: null });
    expect(split.onExpand).not.toHaveBeenCalled();

    // With the terminal hidden the hint is the way to it, and a question the agent answers there takes the owner to it.
    const full = await open(reviewOf(), { expanded: true });
    expect(hintOf(full), 'the hint is a button').toBeDefined();
    full.click(hintOf(full), 'the terminal hint');
    expect(full.onExpand.mock.calls).toEqual([[false]]);

    const asking = await open(reviewOf(), { expanded: true });
    asking.click(asking.askOf(SETTINGS), 'the Ask why button of settings.ts');
    expect(asking.answers()).toHaveLength(1);
    asking.result(asking.idOf(asking.answers()[0]), { error: null });
    expect(asking.onExpand.mock.calls).toEqual([[false]]);
  });

  it('draws the parts with the real counts, the worth a look rows and the answer bar', async () => {
    const view = await open(reviewOf(), { filesChanged: 8 });
    const text = view.paneText();

    expect(text).toContain('The login helpers report the real error and the accounts section shows it.');
    expect(text).toContain('8 files · +69 −5 · drawn from the real diff');
    expect(text).not.toContain('not in your review');
    expect(descendants(view.legend()!).filter((host) => host.tag === 'li').map((host) => textOf(host).trim())).toEqual(['as planned', 'not in the plan', 'planned, not changed']);

    // The parts keep the core's order, a planned file that did not change last with the rest; the tests are one part.
    const order = [SETTINGS, ONBOARDING, CLAUDE_LOGIN, ACCOUNT_LOGIN, SECTION];
    const labels = view.buttons().map(labelOf).filter((label) => order.some((path) => label.startsWith(`${path}, `)));
    expect(labels).toEqual([
      `${SETTINGS}, +1 · not in the plan`,
      `${CLAUDE_LOGIN}, +13 −3 · as planned`,
      `${ACCOUNT_LOGIN}, +4 −2 · as planned`,
      `${SECTION}, +3 · as planned`,
      `${ONBOARDING}, planned · not changed`,
    ]);
    const tests = view.buttons().filter((host) => labelOf(host).startsWith('4 test files, '));
    expect(tests.map(labelOf)).toEqual(['4 test files, +48 · 4 test files']);
    // Its directory line reads like the other parts' (a folder ends with a slash), each folder once.
    const dirs = textOf(descendants(tests[0]!).find((host) => classesOf(host).includes('spart-dir'))!);
    expect(dirs).toMatch(/\/$/);
    expect(dirs).toContain('packages/core/test');
    expect(dirs).toContain('packages/ui/test');
    expect(dirs.split('packages/core/test')).toHaveLength(2);
    expect(dirs.split('packages/ui/test')).toHaveLength(2);
    expect(textOf(tests[0]!)).toContain('4 test files');
    expect(textOf(view.partButton(SETTINGS)!)).toContain('packages/protocol/src/');
    expect(textOf(view.partButton(SETTINGS)!)).toContain('settings.ts');
    for (const host of view.buttons().filter((entry) => labelOf(entry).includes(', '))) {
      expect(host.props.type).toBe('button');
      expect(Number(host.props.tabIndex ?? 0)).toBeGreaterThanOrEqual(0);
    }

    // Worth a look: the off-plan file and the planned file that did not change, each with its own Ask why.
    expect(text).toContain('Worth a look before you accept');
    expect(textOf(view.rowOf(SETTINGS)!)).toContain('changed, but the plan did not list it.');
    expect(textOf(view.rowOf(ONBOARDING)!)).toContain('was in the plan and did not change.');
    expect(view.screen.all(isAsk)).toHaveLength(2);
    expect(view.screen.all(isAsk).map((host) => isDisabled(host))).toEqual([false, false]);

    // The bar: one primary, the parts come before it in tab order, nothing is sent until the owner answers.
    const primary = view.buttons().filter((host) => classesOf(host).some((name) => /primary/.test(name)));
    expect(primary.map((host) => textOf(host).trim())).toEqual(['Accept changes']);
    expect(view.button('Send back')).toBeDefined();
    expect(view.button('Open diff')).toBeDefined();
    expect(view.button('Refresh')).toBeUndefined();
    expect(text).toContain('or answer in the terminal');
    const tabOrder = view.buttons();
    const lastPart = Math.max(...tabOrder.map((host, index) => (labelOf(host).includes(', ') ? index : -1)));
    expect(tabOrder.findIndex((host) => textOf(host).trim() === 'Accept changes')).toBeGreaterThan(lastPart);
    expect(view.sent()).toEqual([]);
  });

  it('names the review by its summary in the pane heading', async () => {
    const view = await open(reviewOf());
    const heading = textOf(view.heading()!);

    expect(heading).toContain('Sign-in errors now reach the settings page');
    expect(heading.trim()).not.toBe('Review');
  });

  it('parts carry their kind and links their tone, and the legend names a review gap', async () => {
    const A = 'packages/core/src/a.ts';
    const B = 'packages/core/src/b.ts';
    const C = 'packages/core/src/c.ts';
    const D = 'packages/core/src/d.ts';
    const E = 'packages/core/src/e.ts';
    const F = 'packages/core/src/f.ts';
    const files = [
      file(A, 'as-planned', 2), file(B, 'no-plan', 1), file(C, 'off-plan', 1), file(D, 'not-changed', 0), file(E, 'unreported', 5, 0, { op: '+' }), file(F, 'reported-unchanged', 0),
    ];
    const view = await open(reviewOf({ files, links: [link(A, B, 'code'), link(B, C, 'agent')] }));

    const kinds = [A, B, C, D, E].map((path) => classesOf(view.partButton(path)!).filter((name) => ['plain', 'off', 'skip', 'unreported', 'more'].includes(name)));
    expect(kinds).toEqual([['plain'], ['plain'], ['off'], ['skip'], ['unreported']]);
    expect(view.partButton(E)!.props['aria-label']).toBe(`${E}, new · +5 · not in your review`);
    expect(view.partButton(F)!.props['aria-label']).toBe(`${F}, reported · not changed`);
    expect(descendants(view.legend()!).filter((host) => host.tag === 'li').map((host) => textOf(host).trim())).toEqual(['as planned', 'not in the plan', 'planned, not changed', 'not in your review']);

    // Links the code found are plain; one the agent only claims is dashed and says so on hover.
    const tones = view.screen.all((host) => host.tag === 'g' && classesOf(host).includes('slink')).map((host) => classesOf(host).filter((name) => name !== 'slink'));
    expect(tones).toEqual([['code'], ['claim']]);
    expect(view.screen.all((host) => host.tag === 'title' && textOf(host) === "agent's claim")).toHaveLength(1);
  });

  it('shows the real diff loading while the layout is pending', async () => {
    let release: () => void = noop;
    laidBy((paths, links) => new Promise<LaidOut>((resolve) => {
      release = () => resolve(grid(paths, links));
    }));
    const files = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => file(`packages/core/src/${name}.ts`, 'as-planned', 1));
    // Only a review with links waits for its layout.
    const view = await open(reviewOf({ files, links: [link(files[0]!.path, files[1]!.path)] }));

    expect(view.paneText()).toContain('Reading the real diff · 6 files');
    expect(view.partButton('packages/core/src/a.ts')).toBeUndefined();

    release();
    await view.settle();
    expect(view.paneText()).not.toContain('Reading the real diff');
    expect(view.partButton('packages/core/src/a.ts')).toBeDefined();
  });

  it('accept sends with a request id and shows the spinner until the result', async () => {
    const view = await open(reviewOf());
    expect(view.answers()).toEqual([]);

    view.click(view.button('Accept changes'), 'the Accept changes button');
    expect(view.answers()).toEqual([{ type: 'board.review.answer', requestId: expect.any(String), cardId: 'c1', reviewId: 'review-1', answer: { kind: 'accept' } }]);
    const requestId = view.idOf(view.answers()[0]);
    expect(requestId.length).toBeGreaterThan(0);

    // Waiting for the core: the clicked button has the spinner, and the bar sends nothing more.
    const waiting = view.button('Accept changes')!;
    expect(isBusy(waiting)).toBe(true);
    expect(hasSpinner(waiting)).toBe(true);
    view.click(waiting, 'the Accept changes button');
    expect(view.answers()).toHaveLength(1);

    // The core agrees; the review is accepted, the keyboard goes back to the terminal and the bar gives way to when it happened.
    expect(view.hub.focus).not.toHaveBeenCalled();
    view.result(requestId, { error: null });
    expect(view.hub.focus).toHaveBeenCalledWith('c1');
    expect(isBusy(view.button('Accept changes')!)).toBe(false);
    view.decide({ status: 'accepted', decidedAt: NOW - 60_000 });
    expect(view.button('Accept changes')).toBeUndefined();
    expect(view.paneText()).toContain('Accepted · ');
  });

  it('shows the core refusal in the bar and lets the owner answer again', async () => {
    const view = await open(reviewOf());
    view.click(view.button('Accept changes'), 'the Accept changes button');
    const first = view.idOf(view.answers()[0]);
    expect(isBusy(view.button('Accept changes')!)).toBe(true);

    const refusal = 'The agent is still working. Wait for it to finish, or answer in the terminal.';
    view.result(first, { error: refusal });

    expect(view.paneText()).toContain(refusal);
    const again = view.button('Accept changes')!;
    expect(isBusy(again)).toBe(false);
    expect(hasSpinner(again)).toBe(false);
    expect(isDisabled(again)).toBe(false);
    view.click(again, 'the Accept changes button');
    const second = view.idOf(view.answers()[1]);
    expect(second).not.toBe(first);
    // The refusal belongs to the answer that was refused.
    expect(view.paneText()).not.toContain(refusal);
  });

  it('send back asks for a note and sends it', async () => {
    const view = await open(reviewOf());
    expect(view.sendBackField()).toBeUndefined();

    view.click(view.button('Send back'), 'the Send back button');
    expect(view.sendBackField()).toBeDefined();
    expect(view.answers()).toEqual([]);

    view.type(view.sendBackField(), 'Handle the error in claude-login.ts too.', 'the note field');
    expect(view.press(view.sendBackField(), 'the note field', { key: 'Enter' }).prevented).toBe(true);

    expect(view.answers()).toEqual([{
      type: 'board.review.answer', requestId: expect.any(String), cardId: 'c1', reviewId: 'review-1', answer: { kind: 'send-back', notes: ['Handle the error in claude-login.ts too.'] },
    }]);
  });

  it('Esc in the send back field cancels it and leaves the pane alone', async () => {
    const view = await open(reviewOf());
    view.click(view.button('Send back'), 'the Send back button');
    view.type(view.sendBackField(), 'never mind', 'the note field');

    const { prevented } = view.press(view.sendBackField(), 'the note field', { key: 'Escape' });

    expect(prevented).toBe(true);
    expect(view.sendBackField()).toBeUndefined();
    expect(view.answers()).toEqual([]);
    expect(view.hub.focus).not.toHaveBeenCalled();
    expect(view.button('Accept changes')).toBeDefined();
  });

  it('text typed in the send back field and not sent goes with the Send back button', async () => {
    const view = await open(reviewOf());
    view.click(view.button('Send back'), 'the Send back button');
    view.type(view.sendBackField(), 'Add a test for the error.', 'the note field');
    expect(view.answers()).toEqual([]);

    view.click(view.button('Send back'), 'the Send back button');

    expect(view.answers()).toEqual([{
      type: 'board.review.answer', requestId: expect.any(String), cardId: 'c1', reviewId: 'review-1', answer: { kind: 'send-back', notes: ['Add a test for the error.'] },
    }]);
  });

  it('ask why sends the path and marks the row asked after the result', async () => {
    const view = await open(reviewOf());
    expect(view.askOf(SETTINGS)).toBeDefined();
    expect(view.askOf(ONBOARDING)).toBeDefined();

    view.click(view.askOf(SETTINGS), 'the Ask why button of settings.ts');
    expect(view.answers()).toEqual([{ type: 'board.review.answer', requestId: expect.any(String), cardId: 'c1', reviewId: 'review-1', answer: { kind: 'ask-why', path: SETTINGS } }]);
    const first = view.idOf(view.answers()[0]);

    // The clicked row waits with the spinner, and the other row sends nothing meanwhile.
    expect(isBusy(view.askOf(SETTINGS)!)).toBe(true);
    expect(hasSpinner(view.askOf(SETTINGS)!)).toBe(true);
    view.click(view.askOf(ONBOARDING), 'the Ask why button of Onboarding.tsx');
    expect(view.answers()).toHaveLength(1);

    view.result(first, { error: null });
    expect(view.hub.focus).not.toHaveBeenCalled();
    expect(textOf(view.rowOf(SETTINGS)!)).toContain('Asked');
    expect(isDisabled(view.askOf(SETTINGS)!)).toBe(true);
    view.click(view.askOf(SETTINGS), 'the asked row');
    expect(view.answers()).toHaveLength(1);

    // Asking does not answer the review, and the other row still asks.
    expect(view.button('Accept changes')).toBeDefined();
    expect(isDisabled(view.askOf(ONBOARDING)!)).toBe(false);
    expect(textOf(view.rowOf(ONBOARDING)!)).not.toContain('Asked');
    view.click(view.askOf(ONBOARDING), 'the Ask why button of Onboarding.tsx');
    expect(view.answers()[1]).toEqual({ type: 'board.review.answer', requestId: expect.any(String), cardId: 'c1', reviewId: 'review-1', answer: { kind: 'ask-why', path: ONBOARDING } });
    expect(view.idOf(view.answers()[1])).not.toBe(first);
  });

  it('open diff defaults to the first flagged part and shows the back control', async () => {
    const view = await open(reviewOf());
    expect(isDisabled(view.button('Open diff')!)).toBe(false);

    view.click(view.button('Open diff'), 'the Open diff button');
    expect(view.diffs()).toEqual([{ type: 'board.review.diff', requestId: expect.any(String), cardId: 'c1', path: SETTINGS }]);

    // The diff replaces the scheme in the pane: a head row with Back, the file and its counts, and the wait.
    expect(view.paneText()).toContain('Reading the diff');
    expect(view.partButton(SETTINGS)).toBeUndefined();
    expect(view.back()).toBeDefined();
    expect(view.back()!.props.autoFocus).toBe(true);
    expect(view.paneText()).toContain(SETTINGS);
    expect(view.paneText()).toContain('+1');
    expect(view.diffHost()).toBeUndefined();

    view.result(view.idOf(view.diffs()[0]), { error: null, diff: DIFF });
    expect(view.paneText()).not.toContain('Reading the diff');
    expect(view.diffHost()!.props['data-path']).toBe(SETTINGS);
    expect(diffView.calls.at(-1)).toMatchObject({ path: SETTINGS, diff: DIFF });
    expect(view.diffs()).toHaveLength(1);
  });

  it('Back and Esc return from the diff to the scheme', async () => {
    const view = await open(reviewOf());
    view.click(view.button('Open diff'), 'the Open diff button');
    view.result(view.idOf(view.diffs()[0]), { error: null, diff: DIFF });

    view.click(view.back(), 'the Back button');
    await view.settle();
    expect(view.diffHost()).toBeUndefined();
    expect(view.back()).toBeUndefined();
    expect(view.partButton(SETTINGS)).toBeDefined();

    // A part the owner picked wins over the flagged one.
    view.click(view.partButton(CLAUDE_LOGIN), 'the claude-login part');
    expect(String(view.partButton(CLAUDE_LOGIN)!.props['aria-pressed'])).toBe('true');
    view.click(view.button('Open diff'), 'the Open diff button');
    expect(view.diffs()[1]).toEqual({ type: 'board.review.diff', requestId: expect.any(String), cardId: 'c1', path: CLAUDE_LOGIN });
    view.screen.unmount();

    // Esc inside the diff is the diff's own: it returns to the scheme and the pane's Esc, which goes to the terminal, does not run.
    const second = await open(reviewOf());
    second.click(second.button('Open diff'), 'the Open diff button');
    second.result(second.idOf(second.diffs()[0]), { error: null, diff: DIFF });
    second.press(second.diffHost(), 'the diff', { key: 'Escape' });
    await second.settle();
    expect(second.diffHost()).toBeUndefined();
    expect(second.partButton(SETTINGS)).toBeDefined();
    expect(second.hub.focus).not.toHaveBeenCalled();
  });

  it('a diff that cannot be read shows its error with Try again', async () => {
    const view = await open(reviewOf());
    view.click(view.button('Open diff'), 'the Open diff button');
    const first = view.idOf(view.diffs()[0]);

    const failure = 'Could not read the diff: the file is gone.';
    view.result(first, { error: failure });
    expect(view.paneText()).toContain(failure);
    expect(view.paneText()).not.toContain('Reading the diff');
    expect(view.back()).toBeDefined();
    expect(view.diffHost()).toBeUndefined();

    view.click(view.button('Try again'), 'the Try again button');
    expect(view.diffs()).toHaveLength(2);
    expect(view.diffs()[1]).toEqual({ type: 'board.review.diff', requestId: expect.any(String), cardId: 'c1', path: SETTINGS });
    const second = view.idOf(view.diffs()[1]);
    expect(second).not.toBe(first);
    expect(view.paneText()).toContain('Reading the diff');
    expect(view.paneText()).not.toContain(failure);

    view.result(second, { error: null, diff: DIFF });
    expect(view.diffHost()!.props['data-path']).toBe(SETTINGS);
  });

  it('open diff waits for a selection when no file is flagged', async () => {
    const files = [file(CLAUDE_LOGIN, 'as-planned', 13, 3), file(ACCOUNT_LOGIN, 'as-planned', 4, 2)];
    const view = await open(reviewOf({ files, links: [] }));

    const openDiff = view.button('Open diff')!;
    expect(isDisabled(openDiff)).toBe(true);
    expect(openDiff.props.title).toBe('Select a file to open its diff');
    view.click(openDiff, 'the Open diff button');
    expect(view.diffs()).toEqual([]);

    view.click(view.partButton(ACCOUNT_LOGIN), 'the account-login part');
    expect(String(view.partButton(ACCOUNT_LOGIN)!.props['aria-pressed'])).toBe('true');
    expect(isDisabled(view.button('Open diff')!)).toBe(false);
    expect(view.button('Open diff')!.props.title).not.toBe('Select a file to open its diff');
    view.click(view.button('Open diff'), 'the Open diff button');
    expect(view.diffs()).toEqual([{ type: 'board.review.diff', requestId: expect.any(String), cardId: 'c1', path: ACCOUNT_LOGIN }]);
  });

  it('an on-demand review shows refresh instead of accept', async () => {
    const files = [file(CLAUDE_LOGIN, 'no-plan', 13, 3), file(ACCOUNT_LOGIN, 'no-plan', 4, 2), file(SETTINGS, 'no-plan', 1)];
    const view = await open(reviewOf({ source: 'owner', summary: null, planId: null, status: null, files, links: [] }), { status: 'working' });
    const text = view.paneText();

    expect(text).toContain('Review · on demand');
    expect(text).toContain('3 files · +18 −5 · drawn from the real diff');
    expect(view.partButton(CLAUDE_LOGIN)).toBeDefined();
    expect(view.button('Accept changes')).toBeUndefined();
    expect(view.button('Send back')).toBeUndefined();
    expect(text).not.toContain('Worth a look');
    expect(view.button('Open diff')).toBeDefined();

    view.click(view.button('Refresh'), 'the Refresh button');
    expect(view.refreshes()).toEqual([{ type: 'board.review.refresh', requestId: expect.any(String), cardId: 'c1' }]);
    const waiting = view.button('Refresh')!;
    expect(isBusy(waiting)).toBe(true);
    expect(hasSpinner(waiting)).toBe(true);
    view.click(waiting, 'the Refresh button');
    expect(view.refreshes()).toHaveLength(1);

    view.result(view.idOf(view.refreshes()[0]), { error: null });
    expect(isBusy(view.button('Refresh')!)).toBe(false);
    expect(hasSpinner(view.button('Refresh')!)).toBe(false);
    expect(view.legend()).toBeUndefined();

    view.click(view.button('Refresh'), 'the Refresh button');
    view.result(view.idOf(view.refreshes()[1]), { error: 'The review could not be computed.' });
    expect(view.paneText()).toContain('The review could not be computed.');
    expect(isBusy(view.button('Refresh')!)).toBe(false);
  });

  it('an empty on-demand review says no changes since the span start', async () => {
    const empty = (spanFrom: number) => reviewOf({ source: 'owner', summary: null, planId: null, status: null, files: [], links: [], spanFrom });
    const lines = new Map<number, string>();
    for (const spanFrom of [BEFORE, AFTER, EARLIER_DAY]) {
      const view = await open(empty(spanFrom), { status: 'working' });
      const text = view.paneText();
      const at = text.indexOf('No changes since ');
      expect(at).toBeGreaterThanOrEqual(0);
      const when = text.slice(at + 'No changes since '.length).trim();
      expect(when).toMatch(/\d/);
      lines.set(spanFrom, when);
      expect(view.button('Refresh')).toBeDefined();
      expect(view.button('Accept changes')).toBeUndefined();
      expect(text).not.toContain('No git here');
      view.screen.unmount();
    }

    // The time is the span's own start, not when the review was counted; a span that began on an earlier day says which day.
    expect(lines.get(BEFORE)).not.toBe(lines.get(AFTER));
    expect(lines.get(EARLIER_DAY)).not.toBe(lines.get(BEFORE));
  });

  it('a gitless review shows the no-git line', async () => {
    const line = 'No git here: CodeRay cannot count changes';
    const agent = await open(reviewOf({ files: [], links: [], planId: null, gitless: true }));
    expect(agent.paneText()).toContain(line);
    expect(agent.paneText()).not.toContain('drawn from the real diff');
    agent.screen.unmount();

    const owner = await open(reviewOf({ source: 'owner', summary: null, planId: null, status: null, files: [], links: [], gitless: true }), { status: 'working' });
    expect(owner.paneText()).toContain(line);
    expect(owner.paneText()).not.toContain('No changes since');
    expect(owner.button('Refresh')).toBeDefined();
  });

  it('an answered review shows when it was answered', async () => {
    const lines = new Map<string, string>();
    for (const [status, copy] of [['accepted', 'Accepted · '], ['sent-back', 'Sent back · '], ['answered', 'Answered in the terminal · ']] as const) {
      const view = await open(reviewOf({ status, decidedAt: BEFORE }), { status: 'working' });
      const text = view.paneText();
      expect(text).toContain(copy);
      const when = text.slice(text.indexOf(copy) + copy.length).trim();
      expect(when).toMatch(/\d/);
      lines.set(status, when);
      expect(view.button('Accept changes')).toBeUndefined();
      expect(view.button('Send back')).toBeUndefined();
      expect(view.screen.all(isAsk).filter((host) => !isDisabled(host))).toEqual([]);
      expect(text).toContain('Worth a look');
      expect(text).not.toContain('before you accept');
      expect(text).not.toContain('or answer in the terminal');
      view.screen.unmount();
    }

    // The time is the decision's own, not when the review was counted.
    const view = await open(reviewOf({ status: 'answered', decidedAt: AFTER }), { status: 'working' });
    const text = view.paneText();
    expect(text.slice(text.indexOf('Answered in the terminal · ') + 'Answered in the terminal · '.length).trim()).not.toBe(lines.get('answered'));
  });

  it('a review from an earlier conversation is read only', async () => {
    const view = await open(reviewOf({ status: null }), { status: 'working' });

    expect(view.paneText()).toContain('This review was for an earlier conversation.');
    expect(view.partButton(SETTINGS)).toBeDefined();
    expect(view.button('Accept changes')).toBeUndefined();
    expect(view.button('Send back')).toBeUndefined();
    expect(view.screen.all(isAsk).filter((host) => !isDisabled(host))).toEqual([]);
    expect(view.paneText()).not.toContain('or answer in the terminal');
  });

  it('files past the limit are drawn as one part that opens a list of them', async () => {
    const plain = Array.from({ length: 45 }, (_, index) => file(`packages/core/src/f${index}.ts`, 'as-planned', 1));
    const tests = ['a', 'b', 'c'].map((name) => file(`packages/core/test/${name}.ts`, 'as-planned', 1));
    const many = [...plain, ...tests];
    const view = await open(reviewOf({ files: many, links: [] }));

    const shown = view.buttons().filter((host) => labelOf(host).startsWith('packages/core/src/f'));
    const more = view.buttons().find((host) => /\d+ more files/.test(textOf(host)))!;
    const hidden = Number(/(\d+) more files/.exec(textOf(more))![1]);
    expect(shown.length + hidden).toBe(45);
    expect(classesOf(more)).toContain('more');
    // At most 40 boxes in all: the tests group and the more part count among them.
    const boxes = view.screen.all((host) => classesOf(host).includes('spart'));
    expect(boxes).toHaveLength(MAX_DRAWN_PARTS);
    expect(boxes).toHaveLength(shown.length + 2);
    expect(view.buttons().filter((host) => labelOf(host).startsWith('3 test files, '))).toHaveLength(1);

    const left = plain.filter((entry) => !shown.some((host) => labelOf(host).startsWith(`${entry.path}, `))).map((entry) => entry.path.slice(entry.path.lastIndexOf('/') + 1));
    expect(left).toHaveLength(hidden);
    for (const name of left) expect(view.paneText()).not.toContain(name);

    view.click(more, 'the more files part');
    for (const name of left) expect(view.paneText()).toContain(name);
  });

  it('draws the parts at the width the layout gives them', async () => {
    laidBy((paths, links) => Promise.resolve(grid(paths, links, 217)));
    const view = await open(reviewOf());
    // The review has its own layout, given the room the pane has.
    expect(layout.layoutReview).toHaveBeenCalled();
    expect(layout.layoutScheme).not.toHaveBeenCalled();
    // The width reaches the canvas as a style (a width or a custom property) on the part or an element around it, not from a fixed CSS size.
    const styled = (host: Host): boolean => {
      for (let node: Host | null = host; node; node = node.parent) {
        const style = node.props.style as Record<string, unknown> | undefined;
        if (style !== undefined && Object.values(style).some((value) => value === 217 || value === '217px')) return true;
      }
      return false;
    };
    expect([SETTINGS, ONBOARDING, CLAUDE_LOGIN, ACCOUNT_LOGIN, SECTION].map((path) => styled(view.partButton(path)!))).toEqual([true, true, true, true, true]);
  });

  it('Accept waits while Send back text is typed', async () => {
    const view = await open(reviewOf());
    view.click(view.button('Send back'), 'the Send back button');
    expect(isDisabled(view.button('Accept changes')!)).toBe(false);

    // Spaces are no note.
    view.type(view.sendBackField(), '   ', 'the note field');
    expect(isDisabled(view.button('Accept changes')!)).toBe(false);

    // A note is not dropped by Accept: Accept waits until it is sent or cleared, and says why.
    view.type(view.sendBackField(), 'Add a test for the error.', 'the note field');
    const accept = view.button('Accept changes')!;
    expect(isDisabled(accept)).toBe(true);
    expect(String(accept.props.title)).toMatch(/note/);
    view.click(accept, 'the Accept changes button');
    expect(view.answers()).toEqual([]);

    view.type(view.sendBackField(), '', 'the note field');
    expect(isDisabled(view.button('Accept changes')!)).toBe(false);
    view.click(view.button('Accept changes'), 'the Accept changes button');
    expect(view.answers()).toEqual([{ type: 'board.review.answer', requestId: expect.any(String), cardId: 'c1', reviewId: 'review-1', answer: { kind: 'accept' } }]);
  });

  it('Esc anywhere in the review leaves the diff first, and Back or Esc puts the keyboard on the file again', async () => {
    const view = await open(reviewOf());
    const openDiff = view.button('Open diff');
    const probe = probeOf(view.partButton(SETTINGS)!);
    view.click(openDiff, 'the Open diff button');
    view.result(view.idOf(view.diffs()[0]), { error: null, diff: DIFF });
    expect(view.diffHost()).toBeDefined();

    // From the bar, which is outside the diff: the diff closes, the pane's own Esc, which goes to the terminal, does not run.
    view.press(view.button('Accept changes'), 'the Accept changes button', { key: 'Escape' });
    expect(view.diffHost()).toBeUndefined();
    expect(view.partButton(SETTINGS)).toBeDefined();
    expect(probe.focus).toHaveBeenCalledTimes(1);
    expect(view.hub.focus).not.toHaveBeenCalled();

    // The next Esc is the pane's: it goes to the terminal.
    view.press(view.partButton(CLAUDE_LOGIN), 'a part', { key: 'Escape' });
    expect(view.hub.focus).toHaveBeenCalledTimes(1);
    expect(view.hub.focus).toHaveBeenCalledWith('c1');
    view.screen.unmount();

    const second = await open(reviewOf());
    const openAgain = second.button('Open diff');
    const again = probeOf(second.partButton(SETTINGS)!);
    second.click(openAgain, 'the Open diff button');
    second.result(second.idOf(second.diffs()[0]), { error: null, diff: DIFF });
    second.click(second.back(), 'the Back button');
    expect(again.focus).toHaveBeenCalledTimes(1);
  });

  it('Enter or a double click opens the diff of a part, a click and Space only select it', async () => {
    const view = await open(reviewOf());

    // Space is the button's own key: it clicks the part and opens nothing.
    expect(view.press(view.partButton(CLAUDE_LOGIN), 'the claude-login part', { key: ' ' }).prevented).toBe(false);
    view.click(view.partButton(CLAUDE_LOGIN), 'the claude-login part');
    expect(String(view.partButton(CLAUDE_LOGIN)!.props['aria-pressed'])).toBe('true');
    expect(view.diffs()).toEqual([]);

    expect(view.press(view.partButton(CLAUDE_LOGIN), 'the claude-login part', { key: 'Enter' }).prevented).toBe(true);
    expect(view.diffs()).toEqual([{ type: 'board.review.diff', requestId: expect.any(String), cardId: 'c1', path: CLAUDE_LOGIN }]);
    view.click(view.back(), 'the Back button');
    await view.settle();

    view.screen.fire(view.partButton(ACCOUNT_LOGIN)!, 'onDoubleClick');
    void view.screen.tree;
    expect(view.diffs()).toHaveLength(2);
    expect(view.diffs()[1]).toEqual({ type: 'board.review.diff', requestId: expect.any(String), cardId: 'c1', path: ACCOUNT_LOGIN });
  });

  it('a part that did not change has no diff to open, and the default skips it', async () => {
    const view = await open(reviewOf());
    const idle = view.partButton(ONBOARDING)!;

    view.press(idle, 'the Onboarding part', { key: 'Enter' });
    view.screen.fire(view.partButton(ONBOARDING)!, 'onDoubleClick');
    expect(view.diffs()).toEqual([]);
    view.click(view.partButton(ONBOARDING), 'the Onboarding part');
    const openDiff = view.button('Open diff')!;
    expect(isDisabled(openDiff)).toBe(true);
    expect(openDiff.props.title).toBe('This file did not change, so it has no diff');
    view.click(openDiff, 'the Open diff button');
    expect(view.diffs()).toEqual([]);
    view.screen.unmount();

    // The first flagged file is one that did not change; the default is the next one that has a diff, and it shows as selected.
    const skipped = 'packages/core/src/skipped.ts';
    const surprise = 'packages/core/src/surprise.ts';
    const plain = 'packages/core/src/plain.ts';
    const files = [file(skipped, 'not-changed', 0), file(surprise, 'unreported', 5, 0, { op: '+' }), file(plain, 'as-planned', 2)];
    const second = await open(reviewOf({ files, links: [] }));
    expect(String(second.partButton(surprise)!.props['aria-pressed'])).toBe('true');
    expect(String(second.partButton(skipped)!.props['aria-pressed'])).toBe('false');
    second.click(second.button('Open diff'), 'the Open diff button');
    expect(second.diffs()).toEqual([{ type: 'board.review.diff', requestId: expect.any(String), cardId: 'c1', path: surprise }]);
  });

  it('the count line counts the files that changed, and takes the core total only at the cap', async () => {
    // Nine files are listed and eight changed; a total the core counted elsewhere does not change what the scheme counts.
    const view = await open(reviewOf(), { filesChanged: 12 });
    expect(view.paneText()).toContain('8 files · +69 −5 · drawn from the real diff');
    expect(view.paneText()).not.toContain('12 files');
    view.screen.unmount();

    // At the cap the core listed fewer files than it counted.
    const capped = Array.from({ length: MAX_REVIEW_FILES }, (_, index) => file(`packages/core/src/f${index}.ts`, 'no-plan', 1));
    const atCap = await open(reviewOf({ files: capped, links: [], planId: null }), { filesChanged: 700 });
    expect(atCap.paneText()).toContain(`700 files · +${MAX_REVIEW_FILES} · drawn from the real diff`);
    atCap.screen.unmount();

    const below = await open(reviewOf({ files: capped.slice(1), links: [], planId: null }), { filesChanged: 700 });
    expect(below.paneText()).toContain(`${MAX_REVIEW_FILES - 1} files · +${MAX_REVIEW_FILES - 1} · drawn from the real diff`);
    expect(below.paneText()).not.toContain('700 files');
  });

  it('links into the grouped test files are one link to the group, and the code wins over a claim', async () => {
    const source = 'packages/core/src/source.ts';
    const names = ['a', 'b', 'c'].map((name) => `packages/core/test/${name}.ts`);
    const files = [file(source, 'as-planned', 2), ...names.map((path) => file(path, 'as-planned', 1))];
    const links = [link(source, names[0]!, 'code'), link(source, names[1]!, 'agent'), link(names[2]!, source, 'agent')];
    const view = await open(reviewOf({ files, links }));

    const tones = view.screen.all((host) => host.tag === 'g' && classesOf(host).includes('slink')).map((host) => classesOf(host).filter((name) => name !== 'slink'));
    expect(tones).toEqual([['code'], ['claim']]);
  });

  it('a refused Ask why shows the refusal and the row can ask again', async () => {
    const view = await open(reviewOf());
    view.click(view.askOf(SETTINGS), 'the Ask why button of settings.ts');
    const first = view.idOf(view.answers()[0]);

    const refusal = 'The agent is still working. Wait for it to finish, or answer in the terminal.';
    view.result(first, { error: refusal });

    expect(view.paneText()).toContain(refusal);
    expect(textOf(view.rowOf(SETTINGS)!)).not.toContain('Asked');
    expect(isBusy(view.askOf(SETTINGS)!)).toBe(false);
    expect(isDisabled(view.askOf(SETTINGS)!)).toBe(false);
    view.click(view.askOf(SETTINGS), 'the Ask why button of settings.ts');
    expect(view.answers()).toHaveLength(2);
    expect(view.idOf(view.answers()[1])).not.toBe(first);
  });

  it('a binary file shows a note in place of lines', async () => {
    const view = await open(reviewOf());
    view.click(view.button('Open diff'), 'the Open diff button');
    view.result(view.idOf(view.diffs()[0]), { error: null, diff: { ...DIFF, binary: true } });

    expect(view.paneText()).toMatch(/binary file/);
    expect(view.diffHost()).toBeUndefined();
    expect(view.back()).toBeDefined();
  });

  it('a core that does not answer, or cannot be reached, is said so and can be asked again', async () => {
    const silent = 'The CodeRay core did not answer.';
    const offline = 'Not connected to the CodeRay core.';

    const answer = await open(reviewOf());
    answer.click(answer.button('Accept changes'), 'the Accept changes button');
    expect(isBusy(answer.button('Accept changes')!)).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(answer.paneText()).toContain(silent);
    expect(isBusy(answer.button('Accept changes')!)).toBe(false);
    answer.screen.unmount();

    const diff = await open(reviewOf());
    diff.click(diff.button('Open diff'), 'the Open diff button');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(diff.paneText()).toContain(silent);
    expect(diff.paneText()).not.toContain('Reading the diff');
    diff.click(diff.button('Try again'), 'the Try again button');
    expect(diff.diffs()).toHaveLength(2);
    expect(diff.paneText()).toContain('Reading the diff');
    diff.screen.unmount();

    // Nothing could be sent: the line is there at once, and nothing waits.
    const unsent = await open(reviewOf());
    unsent.send.mockReturnValue(false);
    unsent.click(unsent.button('Accept changes'), 'the Accept changes button');
    expect(unsent.paneText()).toContain(offline);
    expect(isBusy(unsent.button('Accept changes')!)).toBe(false);
    unsent.screen.unmount();

    const unreached = await open(reviewOf());
    unreached.send.mockReturnValue(false);
    unreached.click(unreached.button('Open diff'), 'the Open diff button');
    expect(unreached.paneText()).toContain(offline);
    expect(unreached.paneText()).not.toContain('Reading the diff');
    expect(unreached.button('Try again')).toBeDefined();
  });

  it('a stopped card offers resume instead of the bar', async () => {
    for (const status of ['stopped', 'failed'] as const) {
      const view = await open(reviewOf(), { status });
      expect(view.button('Accept changes')).toBeUndefined();
      expect(view.button('Send back')).toBeUndefined();
      expect(view.screen.all(isAsk)).toEqual([]);
      expect(view.paneText()).toContain('Resume the session to answer');
      view.click(view.button('Resume'), 'the Resume button');
      expect(view.sent()).toEqual([expect.objectContaining({ type: 'board.session.resume', cardId: 'c1' })]);
      view.screen.unmount();
    }
  });

  it('a new review closes the open diff and keeps the picked file while the review still has it', async () => {
    const view = await open(reviewOf());
    view.click(view.partButton(CLAUDE_LOGIN), 'the claude-login part');
    view.click(view.button('Open diff'), 'the Open diff button');
    view.result(view.idOf(view.diffs()[0]), { error: null, diff: DIFF });
    expect(view.diffHost()).toBeDefined();

    // The core counts again: the new review takes the place of the old one.
    view.decide({ id: 'review-2', computedAt: NOW });
    await view.settle();
    expect(view.diffHost()).toBeUndefined();
    expect(view.back()).toBeUndefined();
    expect(String(view.partButton(CLAUDE_LOGIN)!.props['aria-pressed'])).toBe('true');

    // A file the next review no longer has is not kept: the default takes its place.
    view.decide({ id: 'review-3', files: FILES.filter((entry) => entry.path !== CLAUDE_LOGIN) });
    await view.settle();
    expect(view.partButton(CLAUDE_LOGIN)).toBeUndefined();
    expect(isDisabled(view.button('Open diff')!)).toBe(false);
    view.click(view.button('Open diff'), 'the Open diff button');
    expect(view.diffs()[1]).toEqual({ type: 'board.review.diff', requestId: expect.any(String), cardId: 'c1', path: SETTINGS });
  });

  it('a layout that cannot be worked out still shows the parts and the bar', async () => {
    laidBy(() => Promise.reject(new Error('no layout')));
    const view = await open(reviewOf());

    expect(view.paneText()).toContain('The links could not be laid out.');
    expect(view.partButton(SETTINGS)).toBeDefined();
    expect(view.partButton(ONBOARDING)).toBeDefined();
    expect(view.button('Accept changes')).toBeDefined();
  });

  it('a refusal, a silent core and an open note do not carry into the next review', async () => {
    const refusal = 'The agent is still working. Wait for it to finish, or answer in the terminal.';
    const silent = 'The CodeRay core did not answer.';

    const refused = await open(reviewOf());
    refused.click(refused.button('Accept changes'), 'the Accept changes button');
    refused.result(refused.idOf(refused.answers()[0]), { error: refusal });
    expect(refused.paneText()).toContain(refusal);
    refused.decide({ id: 'review-2' });
    expect(refused.paneText()).not.toContain(refusal);
    expect(isDisabled(refused.button('Accept changes')!)).toBe(false);
    refused.screen.unmount();

    const quiet = await open(reviewOf());
    quiet.click(quiet.button('Accept changes'), 'the Accept changes button');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(quiet.paneText()).toContain(silent);
    quiet.decide({ id: 'review-2' });
    expect(quiet.paneText()).not.toContain(silent);
    expect(isBusy(quiet.button('Accept changes')!)).toBe(false);
    quiet.screen.unmount();

    const noted = await open(reviewOf());
    noted.click(noted.button('Send back'), 'the Send back button');
    noted.type(noted.sendBackField(), 'Add a test for the error.', 'the note field');
    expect(isDisabled(noted.button('Accept changes')!)).toBe(true);
    noted.decide({ id: 'review-2' });
    expect(noted.sendBackField()).toBeUndefined();
    expect(isDisabled(noted.button('Accept changes')!)).toBe(false);
  });
});
