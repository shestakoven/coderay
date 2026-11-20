import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubProject, TagColor } from '@ide/protocol';
import { ProjectBar, type ProjectBarProps } from '../src/shell/ProjectBar';
import { IDLE, type ProjectStatus } from '../src/project/project-status';
import { descendants, mountTree, textOf, type Host } from './fake-tree';
import { memoryStorage } from './memory-storage';

// No DOM here, so the bar's host elements are read and driven directly. Contract the bar keeps for that:
// - the bar is <header class="pbar-top" aria-label="Projects"> with a role="tablist" aria-label="Open projects" inside; every project is a role="tab" element
//   with data-project-id (and data-tag when coloured) that activates on click; its mark is .ptop-mark, its label .ptop-name, its count .ptop-badge (the
//   number alone, aria-hidden) next to a text for a screen reader, its status dot .ptop-dot with the kind as a second class, its close button .ptop-x.
// - a project's menu opens on onContextMenu of its tab, or on the ContextMenu key / Shift+F10 on its onKeyDown, as an element with role="menu" whose colour
//   row is a role="group" of role="menuitemradio" swatches named by aria-label ("Violet", "No colour"), then a role="menuitem" "Close project".
// - drag is React pointer events like the classic tabs: onPointerDown on the tab, onPointerMove and onPointerUp on the tab or an ancestor; the tab's width
//   comes from currentTarget.offsetWidth (or getBoundingClientRect().width). The fake DOM has no layout, so the drag test hands the handlers a 100 px tab.
// - an arrow, Home or End moves the focus by calling focus() on the tab element the bar holds by ref (a callback ref per tab); Enter and Space on a tab activate it.
// - the room for the tabs comes from a ResizeObserver on an element the bar holds by ref (clientWidth, or the entry's contentRect.width). The first effects
//   of a component run before refs are filled, so the observer is set up by a callback ref or by an effect that runs again when the projects or the shown
//   project change; the overflow test renders the bar with fewer projects first and then with all of them to wake it. Before any measure every tab shows.
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const noop = () => undefined;

interface Sized {
  clientWidth?: number;
  offsetWidth?: number;
  getBoundingClientRect?: () => unknown;
}

// Every live ResizeObserver with what it watches, so a test can give the elements a width and tell the observers.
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
      target.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: width, bottom: 40, width, height: 40 });
      return { target, contentRect: { width, height: 40 }, borderBoxSize: [{ inlineSize: width, blockSize: 40 }], contentBoxSize: [{ inlineSize: width, blockSize: 40 }] };
    });
    if (entries.length > 0) this.callback(entries);
  }
}

const resizeTo = (width: number) => {
  for (const observer of [...FakeResizeObserver.live]) observer.notify(width);
};

beforeEach(() => {
  vi.useFakeTimers();
  FakeResizeObserver.live.clear();
  vi.stubGlobal('window', {
    addEventListener: noop, removeEventListener: noop, innerWidth: 1280, innerHeight: 800,
    requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(0), 0), cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    getComputedStyle: () => ({ paddingLeft: '0px', paddingRight: '0px' }),
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('document', { addEventListener: noop, removeEventListener: noop, activeElement: null });
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('getComputedStyle', () => ({ paddingLeft: '0px', paddingRight: '0px' }));
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const project = (id: string, name: string): HubProject => ({ id, root: `/code/${name}`, name, state: 'running', port: 4000, token: 'token', error: null, color: null });
const PROJECTS = [project('p-alpha', 'alpha'), project('p-beta', 'beta'), project('p-gamma', 'gamma')];

const classesOf = (host: Host): string[] => String(host.props.className ?? '').split(' ');
const hasClass = (host: Host, name: string): boolean => classesOf(host).includes(name);
const within = (host: Host, name: string): Host[] => descendants(host).filter((entry) => hasClass(entry, name));
const labelsFor = (projects: HubProject[]): Record<string, string> => Object.fromEntries(projects.map((entry) => [entry.id, entry.name]));

function handlers() {
  return {
    onActivate: vi.fn<(id: string) => void>(),
    onClose: vi.fn<(id: string) => void>(),
    onReorder: vi.fn<(ids: string[]) => void>(),
    onColor: vi.fn<(id: string, color: TagColor | null) => void>(),
    onNew: vi.fn<(anchor: HTMLElement) => void>(),
    onOverflow: vi.fn<(anchor: HTMLElement, hidden: string[]) => void>(),
    onSettings: vi.fn(),
    onSearch: vi.fn(),
  };
}

function mountBar(extra: Partial<ProjectBarProps> = {}) {
  const calls = handlers();
  const projects = extra.projects ?? PROJECTS;
  const screen = mountTree(
    <ProjectBar projects={projects} labels={labelsFor(projects)} activeId="p-alpha" statusOf={() => IDLE} badges={{}} mac {...calls} {...extra} />,
  );
  const tab = (id: string): Host => screen.find((host) => host.props['data-project-id'] === id)!;
  return { screen, tab, ...calls };
}

describe('ProjectBar', () => {
  it('shows each project as a tab, the shown one selected, and a click activates a project', () => {
    const labels = { 'p-alpha': 'alpha', 'p-beta': 'beta (work)', 'p-gamma': 'gamma' };
    const { screen, tab, onActivate, onClose, onSettings } = mountBar({ labels });
    const bar = screen.find((host) => host.tag === 'header' && host.props['aria-label'] === 'Projects')!;
    const list = descendants(bar).find((host) => host.props.role === 'tablist')!;
    const tabs = descendants(list).filter((host) => host.props.role === 'tab');

    expect(hasClass(bar, 'pbar-top')).toBe(true);
    expect(list.props['aria-label']).toBe('Open projects');
    expect(tabs.map((host) => host.props['data-project-id'])).toEqual(['p-alpha', 'p-beta', 'p-gamma']);
    expect(tabs.map((host) => textOf(within(host, 'ptop-name')[0]!))).toEqual(['alpha', 'beta (work)', 'gamma']);
    expect(tabs.map((host) => within(host, 'ptop-mark').length)).toEqual([1, 1, 1]);
    expect(tabs.map((host) => String(host.props['aria-selected']))).toEqual(['true', 'false', 'false']);
    expect(tabs.map((host) => host.props.tabIndex)).toEqual([0, -1, -1]);
    // With no project shown the first tab is still the one tab stop, so the bar can be reached by keyboard.
    const none = mountBar({ activeId: null });
    expect(none.screen.all((host) => host.props.role === 'tab').map((host) => host.props.tabIndex)).toEqual([0, -1, -1]);

    screen.fire(tab('p-beta'), 'onClick');

    expect(onActivate.mock.calls).toEqual([['p-beta']]);
    expect([onClose.mock.calls.length, onSettings.mock.calls.length]).toEqual([0, 0]);
  });

  it("shows a project's needs-you count with text for a screen reader, and a status dot for working, error, failed and unread only", () => {
    const names = ['alpha', 'beta', 'gamma', 'delta', 'eps', 'zeta', 'eta', 'theta'];
    const projects = names.map((name) => project(`p-${name}`, name));
    const kinds: Record<string, ProjectStatus> = {
      'p-alpha': { kind: 'working', line: 'Running a tool' },
      'p-beta': { kind: 'error', line: 'The agent stopped unexpectedly' },
      'p-gamma': { kind: 'failed', line: 'A session failed to start' },
      'p-delta': { kind: 'unread', line: 'A session finished' },
      'p-eps': { kind: 'attention', line: 'A question is waiting' },
      'p-eta': { kind: 'working', line: 'Running a tool' },
    };
    const { tab } = mountBar({ projects, badges: { 'p-eta': 7, 'p-theta': 1, 'p-zeta': 0 }, statusOf: (id) => kinds[id] ?? IDLE });
    const dotOf = (id: string): string | null => {
      const dot = within(tab(id), 'ptop-dot')[0];
      return dot ? (['working', 'error', 'failed', 'unread', 'attention', 'idle'].find((kind) => hasClass(dot, kind)) ?? 'unnamed') : null;
    };
    const countOf = (id: string): string | null => {
      const badge = within(tab(id), 'ptop-badge')[0];
      return badge ? textOf(badge) : null;
    };
    const spoken = (id: string): string[] => descendants(tab(id)).map(textOf).filter((text) => /^, \d+ sessions? needs? you$/.test(text));

    expect(names.map((name) => dotOf(`p-${name}`))).toEqual(['working', 'error', 'failed', 'unread', null, null, null, null]);
    expect(names.map((name) => countOf(`p-${name}`))).toEqual([null, null, null, null, null, null, '7', '1']);
    expect(names.map((name) => spoken(`p-${name}`))).toEqual([[], [], [], [], [], [], [', 7 sessions need you'], [', 1 session needs you']]);
  });

  it('a coloured project tab carries data-tag and an uncoloured one carries none', () => {
    const projects = [{ ...PROJECTS[0]!, color: 'blue' as const }, PROJECTS[1]!, { ...PROJECTS[2]!, color: 'violet' as const }];
    const { tab } = mountBar({ projects });

    expect(['p-alpha', 'p-beta', 'p-gamma'].map((id) => tab(id).props['data-tag'] ?? null)).toEqual(['blue', null, 'violet']);
  });

  it('the project menu offers a colour row and Close project; picking a colour calls onColor with the project id and closes the menu', () => {
    const projects = [PROJECTS[0]!, { ...PROJECTS[1]!, color: 'teal' as const }, PROJECTS[2]!];
    const { screen, tab, onColor, onClose, onActivate } = mountBar({ projects });
    const menu = () => screen.find((host) => host.props.role === 'menu');
    const radio = (name: string) => screen.all((host) => host.props.role === 'menuitemradio').find((host) => host.props['aria-label'] === name)!;
    const closeItem = () => screen.all((host) => host.props.role === 'menuitem').find((host) => textOf(host).startsWith('Close project'))!;
    const openFor = (id: string) => screen.fire(tab(id), 'onContextMenu', { clientX: 40, clientY: 60 });

    openFor('p-beta');
    const rows = descendants(menu()!).flatMap((host) => (host.props.role === 'group' ? [host.props['aria-label']] : host.props.role === 'menuitem' ? [textOf(host).startsWith('Close project') ? 'Close project' : textOf(host)] : []));
    expect(rows).toEqual(['Project colour', 'Close project']);
    expect(String(radio('Teal').props['aria-checked'])).toBe('true');
    screen.fire(radio('Violet'), 'onClick');
    expect([onColor.mock.calls, menu()]).toEqual([[['p-beta', 'violet']], undefined]);

    openFor('p-beta');
    screen.fire(radio('No colour'), 'onClick');
    expect([onColor.mock.calls, menu(), onClose.mock.calls.length, onActivate.mock.calls.length]).toEqual([[['p-beta', 'violet'], ['p-beta', null]], undefined, 0, 0]);

    // The keyboard opens the menu of the focused tab: the ContextMenu key, and Shift+F10 where there is no such key.
    screen.fire(tab('p-alpha'), 'onKeyDown', { key: 'ContextMenu' });
    screen.fire(radio('Red'), 'onClick');
    screen.fire(tab('p-gamma'), 'onKeyDown', { key: 'F10', shiftKey: true });
    screen.fire(closeItem(), 'onClick');
    expect([onColor.mock.calls.at(-1), onClose.mock.calls, menu(), onActivate.mock.calls.length]).toEqual([['p-alpha', 'red'], [['p-gamma']], undefined, 0]);
  });

  it('middle-click and the close button close a project, and one project has no close button', () => {
    const { screen, tab, onActivate, onClose } = mountBar();
    const closeButton = (id: string) => within(tab(id), 'ptop-x')[0]!;

    screen.fire(tab('p-beta'), 'onAuxClick', { button: 2 });
    expect(onClose).not.toHaveBeenCalled();
    screen.fire(tab('p-beta'), 'onAuxClick', { button: 1 });
    expect(onClose.mock.calls).toEqual([['p-beta']]);

    expect(closeButton('p-gamma').props['aria-label']).toBe('Close gamma');
    screen.fire(closeButton('p-gamma'), 'onClick');
    expect([onClose.mock.calls, onActivate.mock.calls.length]).toEqual([[['p-beta'], ['p-gamma']], 0]);

    const single = mountBar({ projects: [PROJECTS[0]!] });
    expect([single.screen.all((host) => hasClass(host, 'ptop-x')).length, single.screen.all((host) => host.props.role === 'tab').length]).toEqual([0, 1]);
  });

  it('dragging a tab past its neighbour calls onReorder with the new order, and a click after a drag does not activate', () => {
    const { screen, tab, onActivate, onReorder } = mountBar();
    // The fake DOM has no layout: the handlers get a tab that is 100 px wide, and the pointer events bubble up from the tab like they do in a browser.
    const pointer = (id: string, name: 'onPointerDown' | 'onPointerMove' | 'onPointerUp', clientX: number) => {
      const matchesOne = (host: Host, selector: string): boolean => {
        const attribute = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
        if (attribute) return host.props[attribute[1]!] !== undefined && (attribute[2] === undefined || String(host.props[attribute[1]!]) === attribute[2]);
        return selector.startsWith('.') ? hasClass(host, selector.slice(1)) : host.tag === selector;
      };
      const origin = tab(id);
      const closest = (selector: string) => {
        for (let node: Host | null = origin; node; node = node.parent) if (selector.split(',').some((part) => matchesOne(node!, part.trim()))) return {};
        return null;
      };
      const dom = () => ({
        offsetWidth: 100, clientWidth: 100, closest, setPointerCapture: vi.fn(), releasePointerCapture: vi.fn(), hasPointerCapture: () => true, focus: vi.fn(),
        getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 }),
      });
      let stopped = false;
      for (let node: Host | null = origin; node && !stopped; node = node.parent) {
        const handler = node.props[name];
        if (typeof handler !== 'function') continue;
        handler({
          button: 0, buttons: name === 'onPointerUp' ? 0 : 1, pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX, clientY: 20, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
          target: dom(), currentTarget: dom(), preventDefault: noop, stopPropagation: () => { stopped = true; }, persist: noop,
        });
      }
    };

    // A press that moves less than 5 px is a click, not a drag.
    pointer('p-beta', 'onPointerDown', 300);
    pointer('p-beta', 'onPointerMove', 303);
    pointer('p-beta', 'onPointerUp', 303);
    screen.fire(tab('p-beta'), 'onClick');
    expect([onReorder.mock.calls.length, onActivate.mock.calls]).toEqual([0, [['p-beta']]]);

    // A drag that ends in the tab's own slot reorders nothing.
    pointer('p-beta', 'onPointerDown', 300);
    pointer('p-beta', 'onPointerMove', 330);
    pointer('p-beta', 'onPointerUp', 330);
    expect(onReorder).not.toHaveBeenCalled();

    pointer('p-alpha', 'onPointerDown', 100);
    pointer('p-alpha', 'onPointerMove', 160);
    pointer('p-alpha', 'onPointerMove', 220);
    pointer('p-alpha', 'onPointerUp', 220);
    expect(onReorder.mock.calls).toEqual([[['p-beta', 'p-alpha', 'p-gamma']]]);

    screen.fire(tab('p-alpha'), 'onClick');
    expect(onActivate.mock.calls).toEqual([['p-beta']]);
    vi.runAllTimers();
    screen.fire(tab('p-alpha'), 'onClick');
    expect(onActivate.mock.calls).toEqual([['p-beta'], ['p-alpha']]);
  });

  it('ArrowLeft and ArrowRight move to the next tab and activate it', () => {
    const { screen, tab, onActivate } = mountBar({ activeId: 'p-beta' });
    const press = (id: string, key: string) => screen.fire(tab(id), 'onKeyDown', { key });

    // The focus moves with the arrow: the tab element the bar holds by ref (a callback ref per tab) gets focus().
    const beta = tab('p-beta');
    const focus = vi.fn();
    (tab('p-gamma').props.ref as (node: unknown) => void)({ focus });
    const right = screen.fire(beta, 'onKeyDown', { key: 'ArrowRight' });
    expect(focus).toHaveBeenCalledTimes(1);
    press('p-beta', 'ArrowLeft');
    expect([onActivate.mock.calls, right.prevented]).toEqual([[['p-gamma'], ['p-alpha']], true]);

    // The ends do not wrap round; Home and End jump to the first and last tab; Enter and Space activate the focused tab.
    press('p-alpha', 'ArrowLeft');
    press('p-gamma', 'ArrowRight');
    expect(onActivate.mock.calls).toHaveLength(2);
    press('p-gamma', 'Home');
    press('p-alpha', 'End');
    press('p-gamma', 'Enter');
    press('p-gamma', ' ');
    expect(onActivate.mock.calls.slice(2)).toEqual([['p-alpha'], ['p-gamma'], ['p-gamma'], ['p-gamma']]);
  });

  it('tabs that do not fit go behind an overflow button that names how many are hidden and passes their ids', () => {
    const all = Array.from({ length: 12 }, (_, index) => project(`p-${String(index + 1).padStart(2, '0')}`, `proj${index + 1}`));
    const ids = all.map((entry) => entry.id);
    const calls = handlers();
    const wake: { next?: () => void } = {};
    const menu = { open: false };
    // Renders the bar with eleven projects and the first one shown, then (on wake) with all twelve and the last one shown, so a measure that waits for the refs runs.
    function Harness() {
      const [step, setStep] = useState(0);
      wake.next = () => setStep(1);
      const projects = step === 0 ? all.slice(0, 11) : all;
      return <ProjectBar projects={projects} labels={labelsFor(all)} activeId={step === 0 ? ids[0]! : ids[11]!} statusOf={() => IDLE} badges={{}} mac overflowOpen={menu.open} {...calls} />;
    }
    const screen = mountTree(<Harness />);
    wake.next!();
    void screen.tree;
    const shown = () => screen.all((host) => host.props.role === 'tab').map((host) => String(host.props['data-project-id']));
    const overflow = () => screen.find((host) => host.tag === 'button' && hasClass(host, 'ptop-ovf'));

    resizeTo(4000);
    expect(shown()).toEqual(ids);
    expect(overflow()).toBeUndefined();

    // Twelve tabs at their 96 px minimum need 1152 px: at 1000 some spill into the menu, and the shown (last) tab stays.
    resizeTo(1000);
    const visible = shown();
    const hidden = ids.filter((id) => !visible.includes(id));
    expect(hidden.length).toBeGreaterThan(0);
    expect(visible).toContain(ids[11]);
    expect(visible).toEqual(ids.filter((id) => visible.includes(id)));
    const button = overflow()!;
    expect([button.props['aria-haspopup'], String(button.props['aria-expanded'])]).toEqual(['menu', 'false']);
    // The count is in what a screen reader reads (the label when there is one, else the text) and in the tooltip.
    for (const words of [button.props['aria-label'] ?? textOf(button), button.props['data-tip']].filter((text) => text !== undefined)) expect(String(words)).toMatch(new RegExp(`\\b${hidden.length}\\b`));
    screen.fire(button, 'onClick');
    expect(calls.onOverflow).toHaveBeenCalledTimes(1);
    expect(calls.onOverflow.mock.calls[0]![0]).toBeDefined();
    expect(calls.onOverflow.mock.calls[0]![1]).toEqual(hidden);
    menu.open = true;
    expect(String(overflow()!.props['aria-expanded'])).toBe('true');

    resizeTo(4000);
    expect([shown(), overflow()]).toEqual([ids, undefined]);
  });

  it('the open-project, search and settings buttons call their handlers, and the settings button names the review count', () => {
    const { screen, onNew, onSearch, onSettings, onActivate, onClose } = mountBar({ settingsCount: 3 });
    const button = (label: string) => screen.find((host) => host.tag === 'button' && host.props['aria-label'] === label)!;
    const plus = button('Open project');

    expect([plus.props['aria-haspopup'], String(plus.props['aria-expanded'])]).toEqual(['menu', 'false']);
    screen.fire(plus, 'onClick');
    screen.fire(button('Search projects and sessions'), 'onClick');
    screen.fire(button('Settings, 3 to review'), 'onClick');

    expect([onNew.mock.calls.length, onSearch.mock.calls.length, onSettings.mock.calls.length]).toEqual([1, 1, 1]);
    expect(onNew.mock.calls[0]![0]).toBeDefined();
    expect([onActivate.mock.calls.length, onClose.mock.calls.length]).toEqual([0, 0]);

    expect(String(mountBar({ newOpen: true }).screen.find((host) => host.props['aria-label'] === 'Open project')!.props['aria-expanded'])).toBe('true');
    const quiet = mountBar();
    expect([quiet.screen.find((host) => host.tag === 'button' && host.props['aria-label'] === 'Settings') !== undefined, quiet.screen.find((host) => String(host.props['aria-label'] ?? '').includes('to review'))]).toEqual([true, undefined]);
  });

  it('the settings button has a cog icon, not rays', () => {
    const { screen } = mountBar();
    const gear = screen.find((host) => host.tag === 'button' && host.props['aria-label'] === 'Settings')!;
    const shapes = descendants(gear);
    const closed = shapes.filter((host) => host.tag === 'path' && /[Zz]$/.test(String(host.props.d).trim()));

    // The sun it replaces was a circle with eight separate strokes; a cog is one toothed outline closed with Z (a hub circle is optional).
    expect(shapes.filter((host) => host.tag === 'line')).toHaveLength(0);
    expect(closed).toHaveLength(1);
  });
});
