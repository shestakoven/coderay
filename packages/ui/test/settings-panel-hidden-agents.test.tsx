import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineId, LaunchSettingsView, Policy, SettingsView } from '@ide/protocol';
import { SettingsPanel } from '../src/settings/SettingsPanel';
import { blocksOf } from '../src/settings/categories';
import { descendants, mountTree, textOf } from './fake-tree';
import { memoryStorage } from './memory-storage';

// What hiding an agent does once the panel is used, not only rendered: the search leaves the agent's account block out, and an Accounts page left empty offers the way to Sessions.
// No DOM here, so the panel's host elements are read and driven directly: the search is <input aria-label="Search settings">, a setting is a <section> whose <h3> is its title,
// the link on the empty page is a <button> reading "Choose agents in Sessions".
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const noop = () => undefined;

beforeEach(() => {
  const store = memoryStorage();
  vi.stubGlobal('window', { addEventListener: noop, removeEventListener: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, setTimeout, clearTimeout, localStorage: store, matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }) });
  vi.stubGlobal('localStorage', store);
  vi.stubGlobal('document', { activeElement: null, documentElement: { dataset: {}, style: { setProperty: noop, removeProperty: noop } }, addEventListener: noop, removeEventListener: noop });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const policy: Policy = { mode: 'B', guarded: [], harness: [], outsideAllowed: [], autoApproveMaxFiles: 3 };
const entry = (engine: EngineId) => ({ engine, accounts: [], activeId: null });

const SETTINGS: SettingsView = {
  servers: [],
  problems: [],
  fileHashes: { ideServers: 'a', trust: 'b' },
  externalEdits: { ideServers: false, trust: false, trustApproves: [] },
  policy: { ide: policy, project: {}, effective: policy, hashes: { ide: 'a', project: 'b' }, externalEdits: { ide: false, project: false }, edited: { ide: null, project: null }, problems: [] },
  claudeCodeServers: [],
  accounts: { engines: [entry('claude'), entry('codex'), entry('opencode')], login: { state: 'idle', engine: null, method: null, url: null, userCode: null, error: null } },
  backgroundAi: { choice: { mode: 'auto' }, onboarded: true, status: { state: 'ready', engine: 'claude', modelId: 'haiku', note: null }, options: [] },
};

const hiding = (...hiddenEngines: EngineId[]): LaunchSettingsView => ({ ide: {}, project: {}, effective: { permission: 'cli', defaultAccounts: {}, hiddenEngines } });

function mountPanel(launch: LaunchSettingsView, initialCategory: 'accounts' | 'sessions' = 'accounts') {
  const screen = mountTree(
    <SettingsPanel settings={SETTINGS} lastResult={null} providers={{}} loadProviders={noop} sessionServers={[]} send={() => true} onClose={noop} initialCategory={initialCategory} launch={launch} sendBoard={() => true} />,
  );
  const titles = () => screen.all((host) => host.tag === 'section' && String(host.props.className ?? '').split(' ').includes('sw-setting')).map((section) => textOf(descendants(section).find((host) => host.tag === 'h3')!));
  const search = (text: string) => screen.type(screen.find((host) => host.tag === 'input' && host.props['aria-label'] === 'Search settings')!, text);
  const link = () => screen.find((host) => host.tag === 'button' && textOf(host).includes('Choose agents in Sessions'));
  return { screen, titles, search, link };
}

describe('SettingsPanel with hidden agents', () => {
  it("the search does not find a hidden agent's accounts block, and the empty Accounts page leads to Sessions", () => {
    const codex = blocksOf('accounts').find((block) => block.id === 'accounts-codex')!.title;

    const shown = mountPanel(hiding());
    shown.search('codex');
    expect(shown.titles()).toContain(codex);

    const hidden = mountPanel(hiding('codex'));
    hidden.search('codex');
    expect(hidden.titles()).not.toContain(codex);

    const none = mountPanel(hiding('claude', 'codex', 'opencode'));
    expect([none.titles(), none.link() !== undefined]).toEqual([[], true]);
    none.screen.fire(none.link()!, 'onClick');
    expect([none.titles(), none.link()]).toEqual([blocksOf('sessions').map((block) => block.title), undefined]);
  });
});
