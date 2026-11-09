import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardView, ClientMessage, EngineAccountsView, EngineStatus, HubProject, LaunchSettingsView, Policy, SettingsView } from '@ide/protocol';
import { ProjectBoard } from '../src/shell/ProjectBoard';
import { card } from './board-fixtures';
import { isCheckbox, toggleEvent } from './checkbox';
import { THREE_ENGINES } from './model-fixtures';
import { descendants, mountTree, textOf } from './fake-tree';
import { memoryStorage } from './memory-storage';

// Starting a session from the board's New session dialog, with no DOM and no socket (the stand-ins are the ones of project-board-scheme.test.tsx). Contract the board keeps for that:
// only hooks from 'react', no portal; a "New session" <button>; the dialog's engines are role="radio" elements and Enter is a keydown on the checked one; Account is
// <select aria-label="Account"> whose <option>s hold the account id (System reads "System"); the project-default offer is a checkbox (see ./checkbox).
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const link = vi.hoisted(() => ({
  onMessage: null as null | ((message: unknown) => void),
  onStatus: null as null | ((status: string) => void),
  send: null as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock('../src/net/socket', () => ({
  connect: (_token: string, onMessage: (message: unknown) => void, onStatus: (status: string) => void) => {
    link.onMessage = onMessage;
    link.onStatus = onStatus;
    return { send: link.send, close: vi.fn() };
  },
  fitsFrame: () => true,
}));
vi.mock('../src/terminal/terminal-hub', () => ({
  TerminalHub: class {
    attach = vi.fn(() => true);
    fit = vi.fn();
    focus = vi.fn();
    dispose = vi.fn();
    restore = vi.fn();
    opened = vi.fn();
    output = vi.fn();
    exited = vi.fn();
    closed = vi.fn();
  },
}));
vi.mock('@xyflow/react', () => ({ ReactFlowProvider: ({ children }: { children?: unknown }) => children }));
vi.mock('../src/overview/OverviewView', () => ({ OverviewView: () => null, OverviewPending: () => null }));
vi.mock('../src/c4/C4View', () => ({ C4View: () => null }));

const noop = () => undefined;
class FakeNode {}

beforeEach(() => {
  vi.useFakeTimers();
  link.send = vi.fn((_message: ClientMessage) => true);
  const store = memoryStorage();
  vi.stubGlobal('window', {
    addEventListener: noop,
    removeEventListener: noop,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (handle: number) => clearTimeout(handle),
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: store,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  });
  vi.stubGlobal('localStorage', store);
  vi.stubGlobal('document', { activeElement: null, addEventListener: noop, removeEventListener: noop });
  vi.stubGlobal('navigator', { platform: 'MacIntel' });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('ResizeObserver', class { observe = noop; unobserve = noop; disconnect = noop; });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const project: HubProject = { id: 'proj', root: '/work/demo', name: 'demo', state: 'running', port: 4317, token: 'x', error: null, color: null };

const board: BoardView = { columns: [{ id: 'col-todo', name: 'To do', cardIds: ['s1'] }], cards: { s1: card('s1', 'idle') } };

const READY: EngineStatus[] = (['claude', 'codex', 'opencode'] as const).map((engine) => ({ engine, state: 'ready', hint: null }));

const policy: Policy = { mode: 'B', guarded: [], harness: [], outsideAllowed: [], autoApproveMaxFiles: 3 };

const ACCOUNTS: EngineAccountsView[] = [
  { engine: 'claude', activeId: 'acc-personal', accounts: [{ id: 'acc-personal', email: 'me@home.dev', createdAt: 1 }, { id: 'acc-work', email: 'me@corp.dev', createdAt: 2 }] },
  { engine: 'codex', activeId: 'cx-1', accounts: [{ id: 'cx-1', email: 'a@x.dev', createdAt: 1 }] },
];

const SETTINGS: SettingsView = {
  servers: [],
  problems: [],
  fileHashes: { ideServers: 'a', trust: 'b' },
  externalEdits: { ideServers: false, trust: false, trustApproves: [] },
  policy: { ide: policy, project: {}, effective: policy, hashes: { ide: 'a', project: 'b' }, externalEdits: { ide: false, project: false }, edited: { ide: null, project: null }, problems: [] },
  claudeCodeServers: [],
  accounts: { engines: ACCOUNTS, login: { state: 'idle', engine: null, method: null, url: null, userCode: null, error: null } },
  backgroundAi: { choice: { mode: 'auto' }, onboarded: true, status: { state: 'ready', engine: 'claude', modelId: 'haiku', note: null }, options: [] },
};

// The project sets a permission mode and a Codex default of its own, and none for Claude: Claude prefills its active account.
const LAUNCH: LaunchSettingsView = {
  ide: {},
  project: { permission: 'edits', defaultAccounts: { codex: 'cx-1' } },
  effective: { permission: 'edits', defaultAccounts: { codex: 'cx-1' }, hiddenEngines: [] },
};

function mountBoard() {
  const screen = mountTree(
    <ProjectBoard project={project} token="x" active settingsRequest={0} onBadge={noop} onBusy={noop} onStatus={noop} onReview={noop} onLimits={noop} />,
  );
  link.onStatus!('open');
  for (const message of [
    { type: 'board.snapshot', board },
    { type: 'launch.settings', view: LAUNCH },
    { type: 'settings.snapshot', settings: SETTINGS },
    { type: 'engines.snapshot', engines: READY },
    { type: 'models.snapshot', models: THREE_ENGINES },
  ]) link.onMessage!(message);

  const radios = () => screen.all((host) => host.props.role === 'radio');
  const select = () => screen.find((host) => host.tag === 'select' && host.props['aria-label'] === 'Account')!;
  const sent = () => link.send.mock.calls.map(([message]) => message as ClientMessage);

  /** Opens the dialog, picks the engine (Claude when not named) and the account whose option reads `account`, optionally ticks the default box, and starts with Enter. Returns what the board sent since. */
  const startWith = (account: string, tick: boolean, engine?: string): ClientMessage[] => {
    link.send.mockClear();
    screen.fire(screen.find((host) => host.tag === 'button' && textOf(host).includes('New session'))!, 'onClick');
    if (engine) screen.fire(radios().find((host) => textOf(host).includes(engine))!, 'onClick');
    const option = descendants(select()).find((host) => host.tag === 'option' && textOf(host).includes(account))!;
    screen.type(select(), String(option.props.value ?? textOf(option)));
    if (tick) {
      const box = screen.find(isCheckbox);
      if (!box) throw new Error('the dialog offers no default-account checkbox for the picked account');
      screen.fire(box, toggleEvent(box));
    }
    const current = radios().find((host) => host.props['aria-checked'] === true || host.props['aria-checked'] === 'true')!;
    screen.fire(current, 'onKeyDown', { key: 'Enter' });
    void screen.tree;
    return sent();
  };

  return { startWith, dialogOpen: () => radios().length > 0 };
}

describe('ProjectBoard and the default account', () => {
  it('starting with the default checkbox saves the project default account and still starts the session', () => {
    const { startWith, dialogOpen } = mountBoard();
    const saves = (messages: ClientMessage[]) => messages.filter((message) => message.type === 'launch.settings.save');
    const starts = (messages: ClientMessage[]) => messages.filter((message) => message.type === 'board.session.new');

    // Without the tick the session starts under the picked account and the project's settings are left alone.
    const plain = startWith('me@corp.dev', false);
    expect([saves(plain), starts(plain)]).toEqual([[], [expect.objectContaining({ engine: 'claude', accountId: 'acc-work', columnId: 'col-todo' })]]);
    expect(dialogOpen()).toBe(false);

    // With it: the project level gets the pick as Claude's default, next to what the project already had, and the session starts too.
    const ticked = startWith('me@corp.dev', true);
    expect(saves(ticked)).toEqual([
      { type: 'launch.settings.save', requestId: expect.stringMatching(/.+/), level: 'project', settings: { permission: 'edits', defaultAccounts: { codex: 'cx-1', claude: 'acc-work' } } },
    ]);
    expect(starts(ticked)).toEqual([expect.objectContaining({ engine: 'claude', accountId: 'acc-work', columnId: 'col-todo' })]);
    expect(dialogOpen()).toBe(false);

    // System is a valid default (null), and a save the link refuses does not stop the session.
    link.send.mockImplementation((message: ClientMessage) => message.type !== 'launch.settings.save');
    const refused = startWith('System', true);
    expect(saves(refused)).toEqual([
      { type: 'launch.settings.save', requestId: expect.stringMatching(/.+/), level: 'project', settings: { permission: 'edits', defaultAccounts: { codex: 'cx-1', claude: null } } },
    ]);
    expect(starts(refused)).toEqual([expect.objectContaining({ engine: 'claude', accountId: null, columnId: 'col-todo' })]);

    // The default belongs to the engine that was picked: Codex's null replaces its cx-1 and Claude gets nothing.
    const codex = startWith('System', true, 'Codex');
    expect(saves(codex)).toEqual([
      { type: 'launch.settings.save', requestId: expect.stringMatching(/.+/), level: 'project', settings: { permission: 'edits', defaultAccounts: { codex: null } } },
    ]);
    expect(starts(codex)).toEqual([expect.objectContaining({ engine: 'codex', accountId: null, columnId: 'col-todo' })]);

    // Each message is its own request.
    const ids = [...saves(ticked), ...starts(ticked), ...saves(refused), ...starts(refused)].map((message) => (message as { requestId: string }).requestId);
    expect(new Set(ids).size).toBe(4);
  });
});
