import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryStorage } from './memory-storage';

// No DOM here. Contract the hook keeps for that: the window it reads is `window.matchMedia(query)` (its `matches`, and a 'change' listener it adds with
// addEventListener) and `localStorage`; the state is one store for the whole window, read through useSyncExternalStore, which the fake hooks do not have,
// so the mock below gives it on top of them. A second window is the same module loaded again over the same storage.
const graph = vi.hoisted(() => ({ mount: null as null | (typeof import('./fake-hooks'))['mount'] }));

vi.mock('react', async (importOriginal) => {
  const { hooks } = await import('./fake-tree');
  graph.mount = (await import('./fake-hooks')).mount;
  const useSyncExternalStore = <T,>(subscribe: (notify: () => void) => () => void, getSnapshot: () => T): T => {
    const [value, set] = hooks.useState(getSnapshot);
    hooks.useEffect(() => {
      set(getSnapshot());
      return subscribe(() => set(getSnapshot()));
    }, [subscribe]);
    return value;
  };
  return { ...(await importOriginal<typeof import('react')>()), ...hooks, useSyncExternalStore };
});

const NARROW = '(max-width: 899px)';

type Listener = (event: { matches: boolean }) => void;

const media = {
  width: 1280,
  listeners: new Set<Listener>(),
  resize(width: number) {
    media.width = width;
    for (const listener of [...media.listeners]) listener({ matches: width <= 899 });
  },
};

let storage: Storage;

beforeEach(() => {
  media.width = 800;
  media.listeners.clear();
  storage = memoryStorage();
  const matchMedia = (query: string) => ({
    get matches() {
      return query === NARROW && media.width <= 899;
    },
    media: query,
    addEventListener: (_type: string, listener: Listener) => void media.listeners.add(listener),
    removeEventListener: (_type: string, listener: Listener) => void media.listeners.delete(listener),
  });
  vi.stubGlobal('window', { matchMedia, localStorage: storage, addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal('matchMedia', matchMedia);
  vi.stubGlobal('localStorage', storage);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** A window: a fresh copy of the module, as a new window loads it. Returns what mounts one more user of its hook. */
async function loadWindow() {
  vi.resetModules();
  const { useSessionPanelLayout } = await import('../src/shell/session-panel-layout');
  return () => graph.mount!(() => useSessionPanelLayout());
}

describe('useSessionPanelLayout', () => {
  it('the collapse and width choices are kept, shared by every user of the hook, and until a choice the panel follows the window width', async () => {
    const mountUser = await loadWindow();
    const first = mountUser();
    const kept = () => [storage.getItem('coderay.sessions.collapsed'), storage.getItem('coderay.sessions.width')];

    // Until a choice, the window decides, and the panel is 264 px.
    expect([first.output.collapsed, first.output.width, kept()]).toEqual([true, 264, [null, null]]);
    media.resize(1280);
    expect(first.output.collapsed).toBe(false);
    media.resize(899);
    expect(first.output.collapsed).toBe(true);

    // A choice is the owner's: shown in a narrow window, it stays when the window changes, and it is kept.
    first.output.toggle();
    media.resize(1280);
    media.resize(600);
    expect([first.output.collapsed, kept()[0]]).toEqual([false, '0']);

    // Every project view of the window reads the same state and sees a change at once.
    const second = mountUser();
    expect(second.output.collapsed).toBe(false);
    second.output.toggle();
    expect([first.output.collapsed, second.output.collapsed, kept()[0]]).toEqual([true, true, '1']);

    first.output.setWidth(300);
    expect([first.output.width, second.output.width, kept()[1]]).toEqual([300, 300, '300']);
    second.output.setWidth(900);
    expect([first.output.width, second.output.width, kept()[1]]).toEqual([360, 360, '360']);
    first.output.setWidth(50);
    expect([first.output.width, second.output.width, kept()[1]]).toEqual([200, 200, '200']);

    // Another window over the same storage starts from the choices, and a wide window does not undo them.
    media.resize(1280);
    const later = (await loadWindow())();
    expect([later.output.collapsed, later.output.width]).toEqual([true, 200]);

    // A width kept outside the range, by an older build or by hand, is brought back into it.
    storage.setItem('coderay.sessions.width', '999');
    expect((await loadWindow())().output.width).toBe(360);
  });
});
