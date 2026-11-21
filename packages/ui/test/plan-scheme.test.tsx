import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_CONTROL } from '@ide/protocol';
import type { BackgroundAiStatus, CardPlanView, CardStatus, ClientMessage, PlanLinkView, PlanNote, PlanPartView } from '@ide/protocol';
import { SchemePane, type SchemeResult } from '../src/scheme/SchemePane';
import { countLine, notesLength, statusLine } from '../src/scheme/plan-scheme-model';
import type { LaidOut } from '../src/scheme/scheme-layout';
import type { TerminalHub } from '../src/terminal/terminal-hub';
import { card } from './board-fixtures';
import { descendants, mountTree, textOf, type Host } from './fake-tree';

// No DOM here: the plan tab is read and driven through the pane, which is how the board mounts it. Contract the tab keeps for that: only hooks from
// 'react' (useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback, useId), no portal; parts are <button>s labelled "<path>, <status line>",
// a part's pin is an element labelled "Note <n>" inside it; the note field is a <textarea placeholder="Note for the agent"> that claims its own Esc
// (stopPropagation, so the pane's Esc, which returns to the terminal, does not run); a button that waits for the core has aria-busy and a
// spinner element whose class contains "spin"; the layout comes from layoutScheme (mocked here, so no worker is needed).
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const layout = vi.hoisted(() => ({ layoutScheme: vi.fn() }));
vi.mock('../src/scheme/scheme-layout', () => ({ layoutScheme: layout.layoutScheme }));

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
  layout.layoutScheme.mockReset();
  layout.layoutScheme.mockImplementation((paths: string[], links: { from: string; to: string }[]) => Promise.resolve(grid(paths, links)));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A row of parts, a link between each linked pair. */
function grid(paths: string[], links: { from: string; to: string }[], partWidth = 232): LaidOut {
  const parts = paths.map((path, index) => ({ path, x: index * 280, y: 0 }));
  const at = (path: string) => parts.find((entry) => entry.path === path) ?? { path, x: 0, y: 0 };
  return {
    parts,
    links: links.map(({ from, to }) => ({ from, to, points: [{ x: at(from).x + 232, y: 36 }, { x: at(to).x, y: 36 }] })),
    width: paths.length * 280,
    height: 72,
    partWidth,
  };
}

const GATE = 'packages/core/src/gate';
const ENTRY = 'packages/core/src/hook/pre-tool-use.mjs';
const ROUTE = `${GATE}/hook-route.ts`;
const HOOK_GATE = `${GATE}/hook-gate.ts`;
const BUDGET = `${GATE}/small-edit-budget.ts`;
const SCOPE = `${GATE}/scope.ts`;
const POLICY = `${GATE}/policy.ts`;
const CLOSEST = 'packages/core/src/policy/policy.ts';

const part = (path: string, kind: PlanPartView['kind'], role = '', extra: Partial<PlanPartView> = {}): PlanPartView => ({ path, role, kind, closest: null, alreadyExists: false, why: null, ...extra });
const link = (from: string, to: string, source: PlanLinkView['source'] = 'code', label: string | null = null): PlanLinkView => ({ from, to, source, label });

const PARTS: PlanPartView[] = [
  part(ENTRY, 'read'),
  part(ROUTE, 'read'),
  part(HOOK_GATE, 'change', 'asks the budget first'),
  part(BUDGET, 'new', '3 files per task'),
  part(SCOPE, 'change', 'reports touched files'),
  part(POLICY, 'missing', 'reads the policy', { closest: CLOSEST }),
];

const planOf = (overrides: Partial<CardPlanView> = {}): CardPlanView => ({
  id: 'plan-1', revision: 2, title: 'Gate small edits', summary: 'Ask the budget before an edit and count the files touched per task.', parts: PARTS,
  links: [link(ENTRY, ROUTE), link(ROUTE, HOOK_GATE), link(HOOK_GATE, SCOPE)], status: 'pending', editedBeforeAnswer: [], worktreeOutside: false, indexReady: true,
  gitless: false, proposedAt: 100, decidedAt: null, ...overrides,
});

const ready: BackgroundAiStatus = { state: 'ready', engine: 'claude', modelId: 'haiku', note: null };

const classesOf = (host: Host): string[] => String(host.props.className ?? '').split(' ');
const isDisabled = (host: Host): boolean => host.props.disabled === true || String(host.props['aria-disabled']) === 'true';
const isBusy = (host: Host): boolean => String(host.props['aria-busy']) === 'true';
const labelOf = (host: Host): string => String(host.props['aria-label'] ?? '');

/** The detail of a part: the nearest element around `anchor` that also holds the Add note button. */
const detailAround = (view: Awaited<ReturnType<typeof open>>, anchor: Host | undefined, what: string): Host => {
  for (let node = anchor?.parent ?? null; node; node = node.parent) if (descendants(node).some((host) => host.path === view.button('Add note')?.path)) return node;
  throw new Error(`no detail with Add note around ${what}`);
};

interface Options {
  status?: CardStatus;
  drafts?: PlanNote[];
  expanded?: boolean;
}

async function open(plan: CardPlanView, options: Options = {}) {
  const state = {
    card: card('c1', options.status ?? 'needs-you', { control: { ...EMPTY_CONTROL, plan } }),
    drafts: options.drafts ?? [],
    results: new Map<string, SchemeResult>() as ReadonlyMap<string, SchemeResult>,
  };
  const send = vi.fn<(message: ClientMessage) => boolean>(() => true);
  const onDrafts = vi.fn((notes: PlanNote[]) => {
    state.drafts = notes;
  });
  const hub = { attach: vi.fn(), fit: vi.fn(), focus: vi.fn() };
  const onExpand = vi.fn<(expanded: boolean) => void>();
  // Stands for the board above the pane: it keeps the drafts and the results of the core and hands them back down.
  function Board() {
    return (
      <SchemePane
        card={state.card} tab="plan" onTab={noop} onClose={noop} expanded={options.expanded ?? false} onExpand={onExpand} width={560} onWidth={noop} stacked={false} snapshot={null} send={send} results={state.results}
        drafts={state.drafts} onDrafts={onDrafts} hub={hub as unknown as TerminalHub} backgroundAi={ready} onOpenSettings={noop}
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
  /** The part whatever element it is: a plan that no longer waits may draw its parts as something other than buttons. */
  const partHost = (path: string) => screen.all((host) => labelOf(host).startsWith(`${path}, `))[0];
  const field = (placeholder: string) => screen.all((host) => host.tag === 'textarea' || host.tag === 'input').find((host) => host.props.placeholder === placeholder || labelOf(host) === placeholder);
  const noteField = () => field('Note for the agent');
  const paneText = () => textOf(screen.tree);
  /** Everything a person can read or hover: the text, and the titles and labels on elements. */
  const readable = () => [paneText(), ...screen.all((host) => host.props.title !== undefined || host.props['aria-label'] !== undefined).map((host) => `${String(host.props.title ?? '')} ${labelOf(host)}`)].join(' | ');
  const sent = () => send.mock.calls.map(([message]) => message);
  const answers = () => sent().filter((message) => message.type === 'board.plan.answer');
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
  const writeNote = (path: string, text: string) => {
    click(partButton(path), `the part ${path}`);
    type(noteField(), text, 'the note field');
    press(noteField(), 'the note field', { key: 'Enter' });
  };
  const update = (next: Partial<typeof state>) => {
    Object.assign(state, next);
    void screen.tree;
  };
  const result = (requestId: string, outcome: SchemeResult) => {
    update({ results: new Map(state.results).set(requestId, outcome) });
  };
  return { screen, send, hub, onExpand, onDrafts, state, settle, buttons, button, partButton, partHost, field, noteField, paneText, readable, sent, answers, click, type, press, writeNote, update, result };
}

describe('plan scheme', () => {
  it('while expanded, the terminal hint is a button that shows the terminal', async () => {
    const hintOf = (view: Awaited<ReturnType<typeof open>>) => view.buttons().find((host) => textOf(host).includes('answer in the terminal'));
    // Beside the terminal it is a plain line.
    const split = await open(planOf());
    expect([hintOf(split), split.paneText().includes('or answer in the terminal')]).toEqual([undefined, true]);

    // With the terminal hidden it is the way to it.
    const full = await open(planOf(), { expanded: true });
    expect(hintOf(full), 'the hint is a button').toBeDefined();
    full.click(hintOf(full), 'the terminal hint');
    expect(full.onExpand.mock.calls).toEqual([[false]]);
  });

  it('shows the title, summary and the answer bar', async () => {
    const plan = planOf();
    const view = await open(plan);
    const text = view.paneText();

    expect(text).toContain('Gate small edits');
    expect(text).toContain(plan.summary);
    expect(text).toContain(countLine(plan));
    expect(text).toContain('5 files · 1 not in the code · drawn from the code index');
    expect(text).toContain('Stops by instruction');
    for (const legend of ['new file', 'will change', 'read only', 'not in the code']) expect(text).toContain(legend);
    expect(text).not.toContain("agent's claim");
    expect(text).toContain('Your notes go to the agent with your answer. Click a part to add one.');
    expect(view.field('Add a note for the whole plan')).toBeDefined();

    // One part per file, in the plan's order, as keyboard-reachable buttons with the status line in their name.
    const parts = PARTS.map((entry) => view.partButton(entry.path));
    expect(parts.map((host) => (host === undefined ? null : labelOf(host)))).toEqual(PARTS.map((entry) => `${entry.path}, ${statusLine(entry)}`));
    expect(labelOf(parts[2]!)).toBe(`${HOOK_GATE}, change · asks the budget first`);
    expect(labelOf(parts[5]!)).toBe(`${POLICY}, not in code → ${CLOSEST}`);
    for (const host of parts) {
      expect(host!.props.type).toBe('button');
      expect(Number(host!.props.tabIndex ?? 0)).toBeGreaterThanOrEqual(0);
    }
    expect(textOf(parts[2]!)).toContain(`${GATE}/`);
    expect(textOf(parts[2]!)).toContain('hook-gate.ts');
    expect(textOf(parts[2]!)).toContain('change · asks the budget first');
    // Parts come before the bar in tab order (one snapshot, so the positions compare).
    const order = view.buttons();
    const approve = view.button('Approve plan')!;
    const lastPart = order.findIndex((host) => labelOf(host).startsWith(`${POLICY}, `));
    expect(lastPart).toBeGreaterThanOrEqual(0);
    expect(order.findIndex((host) => textOf(host).trim() === 'Approve plan')).toBeGreaterThan(lastPart);

    // The bar has one primary button and offers no Send before there is a note.
    expect(approve).toBeDefined();
    expect(view.buttons().filter((host) => classesOf(host).some((name) => /primary/.test(name))).map((host) => textOf(host).trim())).toEqual(['Approve plan']);
    expect(view.buttons().filter((host) => textOf(host).trim().startsWith('Send '))).toEqual([]);
    expect(text).toContain('or answer in the terminal');
  });

  it('shows the code index loading while the layout is pending', async () => {
    let release: () => void = noop;
    layout.layoutScheme.mockImplementation((paths: string[], links: { from: string; to: string }[]) => new Promise<LaidOut>((resolve) => {
      release = () => resolve(grid(paths, links));
    }));
    const view = await open(planOf());

    expect(view.paneText()).toContain('Reading the code index · 6 files');
    expect(view.partButton(HOOK_GATE)).toBeUndefined();

    release();
    await view.settle();
    expect(view.paneText()).not.toContain('Reading the code index');
    expect(view.partButton(HOOK_GATE)).toBeDefined();
  });

  it('a note adds a pin and the send button', async () => {
    const view = await open(planOf());
    expect(view.noteField()).toBeUndefined();

    // Click opens the field; Shift+Enter is a newline and leaves it open, Enter saves.
    view.click(view.partButton(BUDGET), 'the small-edit-budget part');
    expect(view.noteField()).toBeDefined();
    view.type(view.noteField(), 'Count files per task, not per session.', 'the note field');
    expect(view.press(view.noteField(), 'the note field', { key: 'Enter', shiftKey: true }).prevented).toBe(false);
    expect(view.noteField()).toBeDefined();
    expect(view.press(view.noteField(), 'the note field', { key: 'Enter' }).prevented).toBe(true);

    expect(view.noteField()).toBeUndefined();
    expect(descendants(view.partButton(BUDGET)!).some((host) => labelOf(host) === 'Note 1' && textOf(host).trim() === '1')).toBe(true);
    expect(view.paneText()).toContain('small-edit-budget.ts');
    expect(view.paneText()).toContain('Count files per task, not per session.');
    expect(view.button('Remove')).toBeDefined();
    expect(view.button('Send 1 note')).toBeDefined();
    expect(view.buttons().filter((host) => classesOf(host).some((name) => /primary/.test(name))).map((host) => textOf(host).trim())).toEqual(['Approve plan']);

    view.writeNote(HOOK_GATE, 'Ask before the edit, not after.');
    expect(view.button('Send 2 notes')).toBeDefined();
    // Pins follow the plan's order, not the order the notes were written in: the gate (part 3) is 1, the budget (part 4) is 2.
    expect(descendants(view.partButton(HOOK_GATE)!).some((host) => labelOf(host) === 'Note 1')).toBe(true);
    expect(descendants(view.partButton(BUDGET)!).some((host) => labelOf(host) === 'Note 2')).toBe(true);
    expect(descendants(view.partButton(BUDGET)!).some((host) => labelOf(host) === 'Note 1')).toBe(false);
  });

  it('a free note is saved with Enter and has no pin', async () => {
    const view = await open(planOf());
    view.type(view.field('Add a note for the whole plan'), 'Ship it behind a flag.', 'the free note field');
    view.press(view.field('Add a note for the whole plan'), 'the free note field', { key: 'Enter' });

    expect(view.onDrafts).toHaveBeenLastCalledWith([{ path: null, text: 'Ship it behind a flag.' }]);
    expect(view.paneText()).toContain('Ship it behind a flag.');
    expect(view.button('Send 1 note')).toBeDefined();
    expect(view.screen.all((host) => /^Note \d+$/.test(labelOf(host)))).toEqual([]);
  });

  it('Esc in the note field cancels it and leaves the pane alone', async () => {
    const view = await open(planOf());
    view.click(view.partButton(SCOPE), 'the scope part');
    view.type(view.noteField(), 'never mind', 'the note field');

    const { prevented } = view.press(view.noteField(), 'the note field', { key: 'Escape' });

    expect(prevented).toBe(true);
    expect(view.noteField()).toBeUndefined();
    expect(view.screen.all((host) => labelOf(host).startsWith('Note '))).toEqual([]);
    expect(view.button('Send 1 note')).toBeUndefined();
    expect(view.onDrafts).not.toHaveBeenCalled();
    expect(view.hub.focus).not.toHaveBeenCalled();
  });

  it('notes sent with the answer follow the pin numbers on screen', async () => {
    const view = await open(planOf(), { drafts: [{ path: null, text: 'Ship it behind a flag.' }] });
    view.writeNote(SCOPE, 'Report only edited files.');
    view.writeNote(ROUTE, 'Keep the route as it is.');

    const inPartOrder: PlanNote[] = [
      { path: ROUTE, text: 'Keep the route as it is.' },
      { path: SCOPE, text: 'Report only edited files.' },
      { path: null, text: 'Ship it behind a flag.' },
    ];
    view.click(view.button('Send 3 notes'), 'the Send button');
    expect(view.answers()).toEqual([{ type: 'board.plan.answer', requestId: expect.any(String), cardId: 'c1', planId: 'plan-1', revision: 2, answer: { kind: 'notes', notes: inPartOrder } }]);

    // The board answers; the bar frees up and Approve carries the same notes along.
    view.result((view.answers()[0] as { requestId: string }).requestId, { error: null });
    view.click(view.button('Approve plan'), 'the Approve plan button');
    expect(view.answers()[1]).toEqual({ type: 'board.plan.answer', requestId: expect.any(String), cardId: 'c1', planId: 'plan-1', revision: 2, answer: { kind: 'approve', notes: inPartOrder } });
  });

  it('approve sends the answer with a request id and shows the spinner until the result', async () => {
    const view = await open(planOf());
    expect(view.answers()).toEqual([]);

    view.click(view.button('Approve plan'), 'the Approve plan button');
    expect(view.answers()).toEqual([{ type: 'board.plan.answer', requestId: expect.any(String), cardId: 'c1', planId: 'plan-1', revision: 2, answer: { kind: 'approve', notes: [] } }]);
    const requestId = (view.answers()[0] as { requestId: string }).requestId;
    expect(requestId.length).toBeGreaterThan(0);

    // Waiting for the core: the clicked button has the spinner, and the bar sends nothing more.
    const waiting = view.button('Approve plan')!;
    expect(isBusy(waiting)).toBe(true);
    expect(descendants(waiting).some((host) => classesOf(host).some((name) => /spin/.test(name)))).toBe(true);
    view.click(waiting, 'the Approve plan button');
    expect(view.answers()).toHaveLength(1);

    // The core agrees; the plan is approved and the bar gives way to when it happened.
    view.result(requestId, { error: null });
    expect(isBusy(view.button('Approve plan')!)).toBe(false);
    view.update({ card: card('c1', 'working', { control: { ...EMPTY_CONTROL, plan: planOf({ status: 'approved', decidedAt: NOW - 60_000 }) } }) });
    expect(view.button('Approve plan')).toBeUndefined();
    expect(view.paneText()).toContain('Approved · ');
  });

  it('shows the core refusal in the bar and lets the owner answer again', async () => {
    const view = await open(planOf());
    view.click(view.button('Approve plan'), 'the Approve plan button');
    const first = (view.answers()[0] as { requestId: string }).requestId;
    expect(isBusy(view.button('Approve plan')!)).toBe(true);

    const refusal = 'The agent is still working. Wait for it to finish, or answer in the terminal.';
    view.result(first, { error: refusal });

    expect(view.paneText()).toContain(refusal);
    const again = view.button('Approve plan')!;
    expect(isBusy(again)).toBe(false);
    expect(isDisabled(again)).toBe(false);
    view.click(again, 'the Approve plan button');
    const second = (view.answers()[1] as { requestId: string }).requestId;
    expect(second).not.toBe(first);
    // The refusal belongs to the answer that was refused.
    expect(view.paneText()).not.toContain(refusal);
  });

  it('agent links carry the claim tooltip', async () => {
    const claimed = planOf({ links: [link(ENTRY, ROUTE, 'code'), link(ROUTE, HOOK_GATE, 'agent')] });
    const view = await open(claimed);
    const tooltips = view.screen.all((host) => host.tag === 'title' && textOf(host) === "agent's claim");
    expect(tooltips).toHaveLength(1);
    expect(view.paneText()).toContain("agent's claim");
    view.screen.unmount();

    const checked = await open(planOf({ links: [link(ENTRY, ROUTE, 'code'), link(ROUTE, HOOK_GATE, 'code')] }));
    expect(checked.screen.all((host) => host.tag === 'title' && textOf(host) === "agent's claim")).toEqual([]);
    expect(checked.paneText()).not.toContain("agent's claim");
  });

  it('parts carry their kind and links their tone, and a missing part shows its closest path in full', async () => {
    // Contract for the styling hooks: a part's class list names its kind, a link's <g class="slink"> names how it is drawn (code, claim, missing).
    const view = await open(planOf({ links: [link(ENTRY, ROUTE, 'code'), link(ROUTE, HOOK_GATE, 'agent'), link(HOOK_GATE, POLICY, 'agent')] }));

    const kinds = PARTS.map((entry) => classesOf(view.partButton(entry.path)!).filter((name) => ['read', 'change', 'new', 'missing'].includes(name)));
    expect(kinds).toEqual([['read'], ['read'], ['change'], ['new'], ['change'], ['missing']]);
    const tones = view.screen.all((host) => host.tag === 'g' && classesOf(host).includes('slink')).map((host) => classesOf(host).filter((name) => name !== 'slink'));
    expect(tones).toEqual([['code'], ['claim'], ['missing']]);

    // The part shows the closest real path in full, and the tooltip has the whole line for when the part has to cut it short.
    expect(textOf(view.partButton(POLICY)!)).toContain(`not in code → ${CLOSEST}`);
    expect(view.partButton(POLICY)!.props.title).toBe(`not in code → ${CLOSEST}`);
  });

  it('a labelled link shows its label at the arrow', async () => {
    // Contract: a link's label goes to the layout on the link it is given (`label`), and the layout's `labelBox` is where the label is drawn, inside the
    // link's <g class="slink">: a <g class="slabel"> holding a <rect> with the box's x, y, width and height (the pill) and the label as its text.
    const box = { x: 240, y: 20, width: 44, height: 18 };
    layout.layoutScheme.mockImplementation((paths: string[], links: { from: string; to: string; label?: string | null }[]) => {
      const laid = grid(paths, links);
      return Promise.resolve({ ...laid, links: laid.links.map((entry, index) => ({ ...entry, labelBox: links[index]!.label ? { ...box, x: box.x + index * 280 } : null })) });
    });
    const view = await open(planOf({ links: [link(ENTRY, ROUTE, 'code', 'asks the budget'), link(ROUTE, HOOK_GATE), link(HOOK_GATE, SCOPE, 'agent', 'reports touched files')] }));

    const asked = layout.layoutScheme.mock.calls.at(-1)![1] as { from: string; to: string; label?: string | null }[];
    const labelAsked = (from: string, to: string) => asked.find((entry) => entry.from === from && entry.to === to)?.label ?? null;
    expect([labelAsked(ENTRY, ROUTE), labelAsked(ROUTE, HOOK_GATE), labelAsked(HOOK_GATE, SCOPE)]).toEqual(['asks the budget', null, 'reports touched files']);

    const slinks = view.screen.all((host) => host.tag === 'g' && classesOf(host).includes('slink'));
    const labels = slinks.map((host) => descendants(host).filter((inner) => inner.tag === 'g' && classesOf(inner).includes('slabel')));
    expect(labels.map((found) => found.map((entry) => textOf(entry).trim()))).toEqual([['asks the budget'], [], ['reports touched files']]);
    const pill = (entry: Host) => descendants(entry).find((inner) => inner.tag === 'rect')?.props;
    expect(pill(labels[0]![0]!)).toMatchObject({ x: 240, y: 20, width: 44, height: 18 });
    expect(pill(labels[2]![0]!)).toMatchObject({ x: 800, y: 20, width: 44, height: 18 });
  });

  it('selecting a part shows its role and why', async () => {
    // Contract: the detail is the nearest element around the why (<p class="pf-detail-why">) that also holds the note field and the Add note button.
    const why = 'The gate has to know the budget before it lets an edit through.';
    const view = await open(planOf({ parts: PARTS.map((entry) => (entry.path === HOOK_GATE ? { ...entry, why } : entry)) }));
    const whys = () => view.screen.all((host) => classesOf(host).includes('pf-detail-why'));
    expect([whys(), view.button('Add note')]).toEqual([[], undefined]);

    view.click(view.partButton(HOOK_GATE), 'the hook-gate part');
    expect(whys().map((host) => textOf(host).trim())).toEqual([why]);
    const detail = detailAround(view, whys()[0], 'the why');
    expect(textOf(detail)).toContain(HOOK_GATE);
    expect(textOf(detail)).toContain('asks the budget first');
    expect(descendants(detail).map((host) => host.path)).toContain(view.noteField()!.path);
    view.type(view.noteField(), 'Ask before the edit, not after.', 'the note field');
    view.click(view.button('Add note'), 'Add note');
    expect(view.onDrafts).toHaveBeenLastCalledWith([{ path: HOOK_GATE, text: 'Ask before the edit, not after.' }]);

    // A part without a why shows its path and role, and no why line.
    view.click(view.partButton(SCOPE), 'the scope part');
    expect(whys()).toEqual([]);
    const plain = detailAround(view, view.noteField(), 'the note field');
    expect(textOf(plain)).toContain(SCOPE);
    expect(textOf(plain)).toContain('reports touched files');
  });

  it('the detail lists the links of the part with their labels', async () => {
    // Contract: one <li> in the detail per link of the part. An outgoing link reads "<label> → <file name of the target>"; an incoming one holds its label and the file name of its source.
    const view = await open(planOf({ links: [link(ENTRY, ROUTE, 'code', 'intercepts the call'), link(ROUTE, HOOK_GATE, 'code', 'asks the budget'), link(ROUTE, SCOPE, 'agent')] }));

    view.click(view.partButton(ROUTE), 'the hook-route part');

    const items = descendants(detailAround(view, view.noteField(), 'the note field')).filter((host) => host.tag === 'li').map((host) => textOf(host).trim());
    expect(items).toHaveLength(3);
    expect(items).toContain('asks the budget → hook-gate.ts');
    expect(items.filter((text) => text.includes('intercepts the call') && text.includes('pre-tool-use.mjs'))).toHaveLength(1);
    expect(items.filter((text) => text.includes('scope.ts'))).toHaveLength(1);
  });

  it('parts of an approved plan open a read-only detail', async () => {
    const why = 'The gate has to know the budget before it lets an edit through.';
    const view = await open(planOf({ status: 'approved', decidedAt: NOW - 60_000, parts: PARTS.map((entry) => (entry.path === HOOK_GATE ? { ...entry, why } : entry)) }), { status: 'working' });
    const whys = () => view.screen.all((host) => classesOf(host).includes('pf-detail-why'));
    expect(whys()).toEqual([]);

    view.click(view.partHost(HOOK_GATE), 'the hook-gate part');

    expect(whys().map((host) => textOf(host).trim())).toEqual([why]);
    let detail: Host | null = whys()[0] ?? null;
    while (detail && !(textOf(detail).includes(HOOK_GATE) && textOf(detail).includes('asks the budget first'))) detail = detail.parent;
    expect(detail, 'a detail with the full path, the role and the why').not.toBeNull();
    expect(view.screen.all((host) => host.tag === 'textarea' || host.tag === 'input')).toEqual([]);
    expect(view.buttons().filter((host) => ['Add note', 'Save note'].includes(textOf(host).trim()))).toEqual([]);
  });

  it('Esc on Add note cancels the note', async () => {
    const view = await open(planOf());
    view.click(view.partButton(SCOPE), 'the scope part');
    view.type(view.noteField(), 'never mind', 'the note field');

    const { prevented } = view.press(view.button('Add note'), 'Add note', { key: 'Escape' });

    expect(prevented).toBe(true);
    expect(view.noteField()).toBeUndefined();
    expect(view.button('Send 1 note')).toBeUndefined();
    expect(view.onDrafts).not.toHaveBeenCalled();
    expect(view.hub.focus).not.toHaveBeenCalled();
  });

  it('a stopped card offers resume instead of the bar', async () => {
    for (const status of ['stopped', 'failed'] as const) {
      const view = await open(planOf(), { status });
      expect(view.button('Approve plan')).toBeUndefined();
      expect(view.paneText()).not.toContain('or answer in the terminal');
      expect(view.paneText()).toContain('Resume the session to answer');
      view.click(view.button('Resume'), 'the Resume button');
      expect(view.sent()).toEqual([expect.objectContaining({ type: 'board.session.resume', cardId: 'c1' })]);
      view.screen.unmount();
    }
  });

  it('an answered plan shows when it was answered', async () => {
    const at = new Date('2026-11-06T09:41:00Z').getTime();
    const later = new Date('2026-11-06T10:05:00Z').getTime();
    const lines = new Map<string, string>();
    for (const [status, copy] of [['approved', 'Approved · '], ['notes', 'Notes sent · '], ['answered', 'Answered in the terminal · ']] as const) {
      const view = await open(planOf({ status, decidedAt: at }), { status: 'working' });
      const text = view.paneText();
      expect(text).toContain(copy);
      const when = text.slice(text.indexOf(copy) + copy.length).trim();
      expect(when).toMatch(/\d/);
      lines.set(status, when);
      expect(view.button('Approve plan')).toBeUndefined();
      expect(view.buttons().filter((host) => textOf(host).trim().startsWith('Send '))).toEqual([]);
      expect(text).not.toContain('or answer in the terminal');
      view.screen.unmount();
    }

    // The time is the decision's own.
    const view = await open(planOf({ status: 'answered', decidedAt: later }), { status: 'working' });
    const text = view.paneText();
    expect(text.slice(text.indexOf('Answered in the terminal · ') + 'Answered in the terminal · '.length).trim()).not.toBe(lines.get('answered'));
  });

  it('a plan from an earlier conversation is read only', async () => {
    const view = await open(planOf({ status: 'superseded' }), { status: 'working' });

    expect(view.paneText()).toContain('This plan was for an earlier conversation.');
    expect(view.paneText()).toContain('Gate small edits');
    expect(view.partButton(HOOK_GATE)).toBeDefined();
    expect(view.button('Approve plan')).toBeUndefined();
    expect(view.paneText()).not.toContain('or answer in the terminal');
    expect(view.buttons().filter((host) => textOf(host).trim().startsWith('Send '))).toEqual([]);
    view.click(view.partButton(HOOK_GATE), 'a part');
    expect(view.noteField()).toBeUndefined();
    expect(view.field('Add a note for the whole plan')).toBeUndefined();
  });

  it('drafts are kept through onDrafts', async () => {
    const view = await open(planOf());
    view.writeNote(HOOK_GATE, 'Ask first.');
    expect(view.onDrafts).toHaveBeenLastCalledWith([{ path: HOOK_GATE, text: 'Ask first.' }]);

    // Back from the board, the same drafts come in again: the pin, the row and the send button are there.
    view.screen.unmount();
    const back = await open(planOf(), { drafts: [{ path: HOOK_GATE, text: 'Ask first.' }, { path: null, text: 'Keep it small.' }] });
    expect(back.screen.all((host) => labelOf(host) === 'Note 1').length).toBeGreaterThanOrEqual(1);
    expect(back.paneText()).toContain('Ask first.');
    expect(back.paneText()).toContain('Keep it small.');
    expect(back.button('Send 2 notes')).toBeDefined();

    // A removed note goes from the drafts and takes its pin and the button with it.
    const remove = back.screen.all((host) => host.tag === 'button' && (textOf(host).trim() === 'Remove' || labelOf(host).startsWith('Remove')));
    expect(remove).toHaveLength(2);
    back.click(remove[1], 'the Remove button of the free note');
    expect(back.onDrafts).toHaveBeenLastCalledWith([{ path: HOOK_GATE, text: 'Ask first.' }]);
    expect(back.button('Send 1 note')).toBeDefined();
    expect(back.paneText()).not.toContain('Keep it small.');
  });

  it('keeps to the server limits: 40 notes, 500 characters each', async () => {
    const tooMany: PlanNote[] = Array.from({ length: 41 }, () => ({ path: null, text: 'Check it.' }));
    const tooLong: PlanNote[] = [{ path: HOOK_GATE, text: 'x'.repeat(501) }];
    const atLimit: PlanNote[] = Array.from({ length: 40 }, () => ({ path: null, text: 'Check it.' }));

    for (const [drafts, limit] of [[tooMany, /\b40\b/], [tooLong, /\b500\b/]] as const) {
      const view = await open(planOf(), { drafts: [...drafts] });
      const send = view.buttons().find((host) => /^Send \d+ notes?$/.test(textOf(host).trim()))!;
      expect(isDisabled(send)).toBe(true);
      expect(isDisabled(view.button('Approve plan')!)).toBe(true);
      expect(view.readable()).toMatch(limit);

      // A disabled button still takes a click or Enter in the browser: nothing goes to the core.
      view.click(send, 'the Send button');
      view.click(view.button('Approve plan'), 'the Approve plan button');
      expect(view.answers()).toEqual([]);
      view.screen.unmount();
    }

    const fine = await open(planOf(), { drafts: atLimit });
    expect(isDisabled(fine.button('Send 40 notes')!)).toBe(false);
    expect(isDisabled(fine.button('Approve plan')!)).toBe(false);
    fine.screen.unmount();

    // A note of exactly 500 characters goes, and so does a typed text of exactly 8000; one more character does not.
    const exact: PlanNote[] = [{ path: HOOK_GATE, text: 'x'.repeat(500) }];
    const edge = await open(planOf(), { drafts: exact });
    expect(isDisabled(edge.button('Approve plan')!)).toBe(false);
    edge.screen.unmount();

    const typedAt = (last: number): PlanNote[] => [...Array.from({ length: 15 }, () => ({ path: null, text: 'y'.repeat(500) })), { path: null, text: 'y'.repeat(last) }];
    expect(notesLength(typedAt(426))).toBe(8000);
    const full = await open(planOf(), { drafts: typedAt(426) });
    expect(isDisabled(full.button('Approve plan')!)).toBe(false);
    full.screen.unmount();
    const over = await open(planOf(), { drafts: typedAt(427) });
    expect(isDisabled(over.button('Approve plan')!)).toBe(true);
  });

  it('counts the typed length past 6000 and stops sending past 8000', async () => {
    const notes = (count: number): PlanNote[] => Array.from({ length: count }, () => ({ path: null, text: 'y'.repeat(480) }));

    const few = await open(planOf(), { drafts: notes(12) });
    expect(notesLength(notes(12))).toBeLessThanOrEqual(6000);
    expect(few.paneText()).not.toMatch(/ of 8000/);
    few.screen.unmount();

    const near = await open(planOf(), { drafts: notes(13) });
    expect(notesLength(notes(13))).toBeGreaterThan(6000);
    expect(notesLength(notes(13))).toBeLessThanOrEqual(8000);
    expect(near.paneText()).toContain(`${notesLength(notes(13))} of 8000`);
    expect(isDisabled(near.button('Send 13 notes')!)).toBe(false);
    near.screen.unmount();

    const over = await open(planOf(), { drafts: notes(17) });
    expect(notesLength(notes(17))).toBeGreaterThan(8000);
    expect(over.paneText()).toContain(`${notesLength(notes(17))} of 8000`);
    expect(isDisabled(over.button('Send 17 notes')!)).toBe(true);
    expect(isDisabled(over.button('Approve plan')!)).toBe(true);
  });

  it('flags edits made before the answer, and a folder without git', async () => {
    const edited = await open(planOf({ editedBeforeAnswer: [HOOK_GATE, SCOPE], gitless: true }));
    expect(edited.paneText()).toContain(`Edited before your answer: ${HOOK_GATE}, ${SCOPE}`);
    expect(edited.paneText()).toContain('No git here: edits before your answer are not detected');
    edited.screen.unmount();

    const clean = await open(planOf());
    expect(clean.paneText()).not.toContain('Edited before your answer');
    expect(clean.paneText()).not.toContain('No git here');
  });

  it('text typed in a note field and not saved goes with Approve plan', async () => {
    const view = await open(planOf());
    view.click(view.partButton(SCOPE), 'the scope part');

    // Spaces are no note.
    view.type(view.noteField(), '   ', 'the note field');
    expect(view.buttons().filter((host) => textOf(host).trim().startsWith('Send '))).toEqual([]);

    view.type(view.noteField(), 'Report only edited files.', 'the note field');
    expect(view.button('Send 1 note')).toBeDefined();
    view.click(view.button('Approve plan'), 'the Approve plan button');
    expect(view.answers()).toEqual([{
      type: 'board.plan.answer', requestId: expect.any(String), cardId: 'c1', planId: 'plan-1', revision: 2,
      answer: { kind: 'approve', notes: [{ path: SCOPE, text: 'Report only edited files.' }] },
    }]);
  });

  it('unsaved text in a part field and in the free field is counted by Send and sent once', async () => {
    const view = await open(planOf(), { drafts: [{ path: HOOK_GATE, text: 'Ask first.' }] });

    // Editing a saved note: the new text replaces it, it is not a second note.
    view.click(view.partButton(HOOK_GATE), 'the hook-gate part');
    view.type(view.noteField(), 'Ask before the edit.', 'the note field');
    expect(view.button('Send 1 note')).toBeDefined();
    view.type(view.field('Add a note for the whole plan'), 'Ship it behind a flag.', 'the free note field');
    expect(view.button('Send 2 notes')).toBeDefined();

    view.click(view.button('Send 2 notes'), 'the Send button');
    expect(view.answers()).toEqual([{
      type: 'board.plan.answer', requestId: expect.any(String), cardId: 'c1', planId: 'plan-1', revision: 2,
      answer: { kind: 'notes', notes: [{ path: HOOK_GATE, text: 'Ask before the edit.' }, { path: null, text: 'Ship it behind a flag.' }] },
    }]);
  });

  it('unsaved text counts toward the limits', async () => {
    const full: PlanNote[] = Array.from({ length: 40 }, () => ({ path: null, text: 'Check it.' }));
    const crowded = await open(planOf(), { drafts: full });
    expect(isDisabled(crowded.button('Approve plan')!)).toBe(false);
    crowded.type(crowded.field('Add a note for the whole plan'), 'One more.', 'the free note field');
    expect(isDisabled(crowded.button('Approve plan')!)).toBe(true);
    expect(crowded.readable()).toMatch(/\b40\b/);
    crowded.click(crowded.button('Approve plan'), 'the Approve plan button');
    expect(crowded.answers()).toEqual([]);
    crowded.screen.unmount();

    const long = await open(planOf());
    long.click(long.partButton(HOOK_GATE), 'the hook-gate part');
    long.type(long.noteField(), 'x'.repeat(501), 'the note field');
    expect(isDisabled(long.button('Approve plan')!)).toBe(true);
    expect(long.readable()).toMatch(/\b500\b/);
  });

  it('switching to another part opens its own field, which takes the focus', async () => {
    const view = await open(planOf());
    view.click(view.partButton(HOOK_GATE), 'the hook-gate part');
    const first = view.noteField()!.path;
    view.type(view.noteField(), 'Ask first.', 'the note field');
    // Typing stays in the same field; another part's field is a new one (keyed by path), so autofocus runs again.
    expect(view.noteField()!.path).toBe(first);

    view.click(view.partButton(SCOPE), 'the scope part');
    const second = view.noteField()!;
    expect(second.path).not.toBe(first);
    expect(second.props.autoFocus).toBe(true);
    expect(String(second.props.value ?? '')).toBe('');
    expect(view.onDrafts).toHaveBeenLastCalledWith([{ path: HOOK_GATE, text: 'Ask first.' }]);
  });

  it('a part opens its note field as a disclosure', async () => {
    const view = await open(planOf());
    const expanded = () => PARTS.map((entry) => String(view.partHost(entry.path)!.props['aria-expanded']));
    expect(expanded()).toEqual(PARTS.map(() => 'false'));
    expect(PARTS.every((entry) => view.partHost(entry.path)!.props['aria-pressed'] === undefined)).toBe(true);

    view.click(view.partButton(SCOPE), 'the scope part');
    expect(expanded()).toEqual(['false', 'false', 'false', 'false', 'true', 'false']);
    const controls = view.partHost(SCOPE)!.props['aria-controls'];
    expect(typeof controls).toBe('string');
    const targets = descendants(view.screen.tree).filter((host) => host.props.id === controls);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.tag === 'textarea' || descendants(targets[0]!).some((host) => host.tag === 'textarea')).toBe(true);
  });

  it('parts of a plan are tab stops whether or not it still waits', async () => {
    const tabStop = (host: Host): boolean => !isDisabled(host) && Number(host.props.tabIndex ?? (host.tag === 'button' ? 0 : -1)) >= 0;
    const waiting = await open(planOf());
    expect(PARTS.map((entry) => tabStop(waiting.partHost(entry.path)!))).toEqual(PARTS.map(() => true));
    waiting.screen.unmount();

    for (const status of ['approved', 'notes', 'answered', 'superseded'] as const) {
      const view = await open(planOf({ status, decidedAt: NOW - 60_000 }), { status: 'working' });
      const hosts = PARTS.map((entry) => view.partHost(entry.path));
      expect(hosts.map((host) => host !== undefined && tabStop(host)), status).toEqual(PARTS.map(() => true));
      view.screen.unmount();
    }
  });

  it('Resume in the pane shows it is working until the session is live again', async () => {
    const view = await open(planOf(), { status: 'stopped' });
    view.click(view.button('Resume'), 'the Resume button');
    expect(view.sent()).toEqual([expect.objectContaining({ type: 'board.session.resume', cardId: 'c1' })]);

    const resume = view.button('Resume')!;
    expect(isBusy(resume)).toBe(true);
    expect(descendants(resume).some((host) => classesOf(host).some((name) => /spin/.test(name)))).toBe(true);
    view.click(resume, 'the Resume button');
    expect(view.sent()).toHaveLength(1);

    view.update({ card: card('c1', 'working', { control: { ...EMPTY_CONTROL, plan: planOf() } }) });
    expect(view.button('Resume')).toBeUndefined();
    expect(view.button('Approve plan')).toBeDefined();
  });

  it('draws the parts at the width the layout gives them', async () => {
    layout.layoutScheme.mockImplementation((paths: string[], links: { from: string; to: string }[]) => Promise.resolve(grid(paths, links, 217)));
    const view = await open(planOf());
    // The width reaches the canvas as a style (a width or a custom property) on the part or an element around it, not from a fixed CSS size.
    const styled = (host: Host): boolean => {
      for (let node: Host | null = host; node; node = node.parent) {
        const style = node.props.style as Record<string, unknown> | undefined;
        if (style !== undefined && Object.values(style).some((value) => value === 217 || value === '217px')) return true;
      }
      return false;
    };
    expect(PARTS.map((entry) => styled(view.partHost(entry.path)!))).toEqual(PARTS.map(() => true));
  });
});
