import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubProject } from '@ide/protocol';
import { ProjectPalette } from '../src/project/ProjectPalette';
import { IDLE } from '../src/project/project-status';
import { mountTree, textOf } from './fake-tree';

// No DOM here, so the palette's host elements are read and driven directly. Contract the palette keeps for that: the query is the one <input>,
// every row is an element with role="option" that picks on click, and Enter is a keydown that bubbles to the role="dialog" element.
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const noop = () => undefined;

beforeEach(() => {
  vi.stubGlobal('window', {
    addEventListener: noop, removeEventListener: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('document', { addEventListener: noop, removeEventListener: noop, activeElement: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const project = (id: string, name: string): HubProject => ({ id, root: `/code/${name}`, name, state: 'running', port: 4000, token: 'token', error: null, color: null });

describe('ProjectPalette', () => {
  it('opens a session by title', () => {
    const projects = [project('p-alpha', 'alpha'), project('p-beta', 'beta')];
    const onOpen = vi.fn<(projectId: string, cardId: string) => void>();
    const onSwitch = vi.fn<(id: string) => void>();
    const screen = mountTree(
      <ProjectPalette
        projects={projects} labels={{}} recent={[]} recency={[]} mac statusOf={() => IDLE} keyOf={() => ''}
        sessions={[{ projectId: 'p-beta', cardId: 'c-9', title: 'Fix login' }, { projectId: 'p-alpha', cardId: 'c-1', title: 'Write docs' }]}
        onSwitch={onSwitch} onRecent={noop} onAction={noop} onOpen={onOpen} onClose={noop}
      />,
    );
    const rows = () => screen.all((host) => host.props.role === 'option').map(textOf);

    screen.type(screen.find((host) => host.tag === 'input')!, 'login');
    expect([rows().some((text) => text.includes('Fix login · beta')), rows().some((text) => text.includes('Write docs'))]).toEqual([true, false]);

    screen.fire(screen.all((host) => host.props.role === 'option')[0]!, 'onClick');
    screen.fire(screen.find((host) => host.props.role === 'dialog')!, 'onKeyDown', { key: 'Enter' });
    expect([onOpen.mock.calls, onSwitch.mock.calls.length]).toEqual([[['p-beta', 'c-9'], ['p-beta', 'c-9']], 0]);
  });

  it('says in its labels that it finds sessions too', () => {
    const screen = mountTree(
      <ProjectPalette projects={[project('p-alpha', 'alpha')]} labels={{}} recent={[]} recency={[]} mac statusOf={() => IDLE} keyOf={() => ''} sessions={[]} onSwitch={noop} onRecent={noop} onAction={noop} onOpen={noop} onClose={noop} />,
    );
    const labelled = [screen.find((host) => host.props.role === 'dialog'), screen.find((host) => host.tag === 'input')].map((host) => String(host?.props['aria-label'] ?? ''));

    expect(labelled.map((label) => /session/i.test(label))).toEqual([true, true]);
  });
});
