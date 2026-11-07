import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubProject } from '@ide/protocol';
import { ProjectSidebar } from '../src/shell/ProjectSidebar';
import { IDLE, type ProjectStatus } from '../src/project/project-status';
import { descendants, mountTree, textOf, type Host } from './fake-tree';
import { memoryStorage } from './memory-storage';

// No DOM here, so the sidebar's host elements are read and driven directly. Contract the sidebar keeps for that: every project is an element with
// data-project-id that activates on click, its needs-you count is a descendant whose whole text is the number (nothing is rendered for 0),
// and the settings gear is a button with aria-label="Settings".
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const noop = () => undefined;

beforeEach(() => {
  vi.stubGlobal('window', {
    addEventListener: noop, removeEventListener: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('document', { addEventListener: noop, removeEventListener: noop, activeElement: null });
  vi.stubGlobal('localStorage', memoryStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const project = (id: string, name: string): HubProject => ({ id, root: `/code/${name}`, name, state: 'running', port: 4000, token: 'token', error: null });
const PROJECTS = [project('p-alpha', 'alpha'), project('p-beta', 'beta'), project('p-gamma', 'gamma')];

function mountSidebar(badges: Record<string, number> = {}, extra: Partial<ComponentProps<typeof ProjectSidebar>> = {}) {
  const onActivate = vi.fn<(id: string) => void>();
  const onClose = vi.fn<(id: string) => void>();
  const onReorder = vi.fn<(ids: string[]) => void>();
  const onNew = vi.fn<(anchor: HTMLElement) => void>();
  const onSettings = vi.fn();
  const screen = mountTree(
    <ProjectSidebar
      projects={PROJECTS}
      labels={Object.fromEntries(PROJECTS.map((entry) => [entry.id, entry.name]))}
      activeId="p-alpha"
      statusOf={() => IDLE}
      badges={badges}
      mac
      onActivate={onActivate}
      onClose={onClose}
      onReorder={onReorder}
      onNew={onNew}
      onSettings={onSettings}
      {...extra}
    />,
  );
  const item = (id: string): Host => screen.find((host) => host.props['data-project-id'] === id)!;
  return { screen, item, onActivate, onClose, onReorder, onNew, onSettings };
}

const countsIn = (host: Host): string[] => descendants(host).map(textOf).filter((text) => /^\d+$/.test(text));

describe('ProjectSidebar', () => {
  it("shows each project's needs-you count", () => {
    const { item } = mountSidebar({ 'p-alpha': 2, 'p-beta': 0, 'p-gamma': 7 });

    expect(countsIn(item('p-alpha'))).toEqual(['2']);
    expect(countsIn(item('p-beta'))).toEqual([]);
    expect(countsIn(item('p-gamma'))).toEqual(['7']);
  });

  it('activates a project on click', () => {
    const { screen, item, onActivate, onClose, onSettings } = mountSidebar();

    screen.fire(item('p-beta'), 'onClick');

    expect(onActivate.mock.calls).toEqual([['p-beta']]);
    expect([onClose.mock.calls.length, onSettings.mock.calls.length]).toEqual([0, 0]);
  });

  it('opens settings from the gear', () => {
    const { screen, onActivate, onSettings } = mountSidebar();
    const gear = screen.find((host) => host.tag === 'button' && host.props['aria-label'] === 'Settings')!;

    screen.fire(gear, 'onClick');

    expect(onSettings).toHaveBeenCalledTimes(1);
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('marks unread and failed projects', () => {
    // Statuses a project can now carry beyond the three it had; the sidebar's dot names each by its kind.
    const kinds: Record<string, ProjectStatus> = {
      'p-beta': { kind: 'unread', line: 'A session finished' } as unknown as ProjectStatus,
      'p-gamma': { kind: 'failed', line: 'A session failed to start' } as unknown as ProjectStatus,
    };
    const { item } = mountSidebar({}, { statusOf: (id) => kinds[id] ?? IDLE });
    const dotOf = (host: Host) => descendants(host).find((entry) => String(entry.props.className ?? '').split(' ').includes('sh-side-dot'))?.props.className;

    expect([dotOf(item('p-alpha')), dotOf(item('p-beta')), dotOf(item('p-gamma'))]).toEqual([undefined, expect.stringContaining('unread'), expect.stringContaining('failed')]);
  });

  it('the collapsed rail keeps search', () => {
    const onSearch = vi.fn();
    const { screen } = mountSidebar({}, { onSearch });
    const toggle = (host: ReturnType<typeof mountSidebar>['screen']) => host.find((entry) => entry.tag === 'button' && entry.props['aria-expanded'] !== undefined && entry.props['aria-haspopup'] === undefined)!;
    const searchIcon = () => screen.find((entry) => entry.tag === 'button' && entry.props['aria-label'] === 'Search projects and sessions');

    expect(String(toggle(screen).props['aria-expanded'])).toBe('true');
    screen.fire(toggle(screen), 'onClick');
    expect(String(toggle(screen).props['aria-expanded'])).toBe('false');
    screen.fire(searchIcon()!, 'onClick');
    expect(onSearch).toHaveBeenCalledTimes(1);

    // Remembered: a fresh sidebar over the same storage starts collapsed.
    expect(localStorage.getItem('coderay.sidebar.collapsed')).not.toBeNull();
    expect(String(toggle(mountSidebar({}, { onSearch }).screen).props['aria-expanded'])).toBe('false');
  });
});
