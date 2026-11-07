import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardEngine, EngineAccountsView, EngineStatus, LaunchSettingsView } from '@ide/protocol';
import { NewSessionDialog } from '../src/board/NewSessionDialog';
import { ENGINE_STATES, THREE_ENGINES } from './model-fixtures';
import { descendants, mountTree, textOf, type Host } from './fake-tree';
import { memoryStorage } from './memory-storage';

// No DOM here, so the dialog's host elements are read and driven directly. Contract the dialog keeps for that: no portal; the engines are role="radio" elements
// (aria-checked, disabled or aria-disabled, text = name then hint, picked by onClick); Enter and Escape are keydown events that bubble from the checked radio to a handler on its group, the dialog or above;
// Account and Model are <select aria-label="Account"|"Model"> whose <option>s hold the account id or model value (System is the one reading "System").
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

type Pick = { engine: CardEngine; accountId: string | null; model: string | null };

const ALL_READY: EngineStatus[] = (['claude', 'codex', 'opencode'] as const).map((engine) => ({ engine, state: 'ready', hint: null }));

// The shape the settings snapshot carries per engine (`accounts.engines`).
const ACCOUNTS: EngineAccountsView[] = [
  { engine: 'claude', activeId: 'acc-personal', accounts: [{ id: 'acc-personal', email: 'me@home.dev', plan: 'Pro', createdAt: 1 }, { id: 'acc-work', email: 'me@corp.dev', plan: 'Max', createdAt: 2 }] },
  { engine: 'codex', activeId: 'cx-2', accounts: [{ id: 'cx-1', email: 'a@x.dev', createdAt: 1 }, { id: 'cx-2', email: 'b@x.dev', plan: 'Plus', createdAt: 2 }] },
  { engine: 'opencode', activeId: null, accounts: [{ id: 'oc-1', email: 'work profile', createdAt: 1 }] },
];

// The project sets a default for Claude only: Codex falls back to its active account, opencode to System.
const LAUNCH: LaunchSettingsView = {
  ide: {},
  project: { defaultAccounts: { claude: 'acc-work' } },
  effective: { permission: 'cli', defaultAccounts: { claude: 'acc-work' } },
};

function mountDialog(overrides: Partial<ComponentProps<typeof NewSessionDialog>> = {}) {
  const onStart = vi.fn<(pick: Pick) => void>();
  const onCancel = vi.fn();
  const screen = mountTree(
    <NewSessionDialog columnId="col-todo" engines={ALL_READY} accounts={ACCOUNTS} models={THREE_ENGINES} launch={LAUNCH} last={null} onStart={onStart} onCancel={onCancel} {...overrides} />,
  );

  const radios = () => screen.all((host) => host.props.role === 'radio');
  const radio = (name: string): Host => radios().find((host) => textOf(host).includes(name))!;
  const checked = (host: Host) => host.props['aria-checked'] === true || host.props['aria-checked'] === 'true';
  const isDisabled = (host: Host) => host.props.disabled === true || host.props['aria-disabled'] === true || host.props['aria-disabled'] === 'true';
  const select = (label: string): Host => screen.find((host) => host.tag === 'select' && host.props['aria-label'] === label)!;
  const options = (control: Host) => descendants(control).filter((host) => host.tag === 'option');
  const valueOf = (option: Host) => String(option.props.value ?? textOf(option));
  const selectedText = (label: string): string => {
    const control = select(label);
    const current = String(control.props.value ?? control.props.defaultValue ?? '');
    const option = options(control).find((candidate) => valueOf(candidate) === current);
    return option ? textOf(option) : '(no option matches the select value)';
  };
  const choose = (label: string, text: string) => screen.type(select(label), valueOf(options(select(label)).find((option) => textOf(option).includes(text))!));
  const pickEngine = (name: string) => screen.fire(radio(name), 'onClick');
  const press = (key: string) => screen.fire(radios().find(checked) ?? radios()[0]!, 'onKeyDown', { key });
  const start = (): Pick[] => {
    onStart.mockClear();
    press('Enter');
    return onStart.mock.calls.map(([pick]) => pick);
  };

  return { screen, onStart, onCancel, radio, radios, checked, isDisabled, selectedText, choose, pickEngine, press, start };
}

describe('NewSessionDialog', () => {
  it("prefills the project's default account", () => {
    const { pickEngine, selectedText, start } = mountDialog();

    // Claude: the project default beats the active account; Codex has no default and takes its active account; opencode has neither and is System.
    const steps = ['Claude', 'Codex', 'opencode'].map((name) => {
      pickEngine(name);
      return { account: selectedText('Account'), started: start() };
    });
    expect(steps).toEqual([
      { account: expect.stringContaining('me@corp.dev'), started: [{ engine: 'claude', accountId: 'acc-work', model: null }] },
      { account: expect.stringContaining('b@x.dev'), started: [{ engine: 'codex', accountId: 'cx-2', model: null }] },
      { account: expect.stringMatching(/^System/), started: [{ engine: 'opencode', accountId: null, model: null }] },
    ]);
  });

  it('disables an engine that is not ready and says why', () => {
    const { radio, isDisabled } = mountDialog({ engines: ENGINE_STATES });

    expect(['Claude', 'Codex', 'opencode', 'Terminal'].map((name) => [name, isDisabled(radio(name))])).toEqual([['Claude', false], ['Codex', true], ['opencode', true], ['Terminal', false]]);
    expect(textOf(radio('Codex'))).toContain('Sign in: run codex login');
    expect(textOf(radio('opencode'))).toContain('Update to ≥ 1.19');
  });

  it('starts on Enter with the picked values', () => {
    const { screen, radio, checked, selectedText, choose, pickEngine, start } = mountDialog({ last: { engine: 'claude', model: 'sonnet' } });

    // As opened: the last pick, with the project's default account.
    expect([checked(radio('Claude')), selectedText('Model')]).toEqual([true, expect.stringContaining('Sonnet 5.5')]);
    expect(start()).toEqual([{ engine: 'claude', accountId: 'acc-work', model: 'sonnet' }]);

    // The owner changes the model and the account, down to System.
    choose('Model', 'Haiku 4.5');
    choose('Account', 'System');
    expect(start()).toEqual([{ engine: 'claude', accountId: null, model: 'haiku' }]);

    // Another engine lists its own models and does not inherit the last model.
    pickEngine('Codex');
    expect(screen.all((host) => host.tag === 'option').map(textOf).some((text) => text.includes('Sonnet 5.5'))).toBe(false);
    expect(start()).toEqual([{ engine: 'codex', accountId: 'cx-2', model: null }]);

    // A terminal has no account and no model.
    pickEngine('Terminal');
    expect(start()).toEqual([{ engine: 'shell', accountId: null, model: null }]);
  });

  it('cancels on Escape without starting', () => {
    const { onStart, onCancel, press } = mountDialog();

    press('Escape');
    expect([onCancel.mock.calls.length, onStart.mock.calls.length]).toEqual([1, 0]);
  });

  it('treats a project default of null as System, not as no default', () => {
    const launch: LaunchSettingsView = { ...LAUNCH, effective: { permission: 'cli', defaultAccounts: { claude: 'acc-work', codex: null } } };
    const { pickEngine, selectedText, start } = mountDialog({ launch });

    pickEngine('Codex');
    expect([selectedText('Account'), start()]).toEqual([expect.stringMatching(/^System/), [{ engine: 'codex', accountId: null, model: null }]]);
  });

  it('returns focus to the control that opened it', () => {
    const opener = { focus: vi.fn() };
    vi.stubGlobal('document', { addEventListener: noop, removeEventListener: noop, activeElement: opener });
    const { screen } = mountDialog();

    expect(opener.focus).not.toHaveBeenCalled();
    screen.unmount();
    expect(opener.focus).toHaveBeenCalledTimes(1);
  });

  it('terminal hides account and model', () => {
    const { screen, pickEngine } = mountDialog();
    const selects = () => screen.all((host) => host.tag === 'select').map((host) => host.props['aria-label']);

    expect(selects()).toEqual(['Account', 'Model']);
    pickEngine('Terminal');
    expect(selects()).toEqual([]);
  });

  it('remembers the model per engine', () => {
    const storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    const first = mountDialog();

    // Within one dialog, going to another engine and back keeps each engine's own pick.
    first.choose('Model', 'Haiku 4.5');
    first.pickEngine('Codex');
    first.choose('Model', 'GPT-6 Luna');
    first.pickEngine('Claude');
    expect(first.selectedText('Model')).toContain('Haiku 4.5');
    first.pickEngine('Codex');
    expect(first.selectedText('Model')).toContain('GPT-6 Luna');

    // Starting a session keeps its model per engine in localStorage, and a later dialog that opens on another engine finds it again.
    first.pickEngine('Claude');
    first.start();
    const keys = Array.from({ length: storage.length }, (_, at) => storage.key(at)!).filter((key) => key.startsWith('coderay.lastModel.'));
    expect(keys.some((key) => key.endsWith('.claude'))).toBe(true);
    const second = mountDialog({ last: { engine: 'opencode', model: null } });
    expect(second.checked(second.radio('opencode'))).toBe(true);
    second.pickEngine('Claude');
    expect(second.selectedText('Model')).toContain('Haiku 4.5');
  });
});
