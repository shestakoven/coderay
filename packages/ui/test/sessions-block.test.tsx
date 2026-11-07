import { describe, expect, it, vi } from 'vitest';
import type { BoardClientMessage, EngineAccountsView, LaunchSettings, LaunchSettingsView } from '@ide/protocol';
import { SessionsBlock } from '../src/settings/SessionsBlock';
import { loadCategory } from '../src/settings/storage';
import { blockedStorage, memoryStorage } from './memory-storage';
import { descendants, mountTree, textOf, type Host } from './fake-tree';

// No DOM here, so the block's host elements are read and driven directly. Contract the block keeps for that: no portal; every choice is a controlled
// <select aria-label=...> whose <option>s hold their own value and whose text starts with the name below. The core's answer (`launch.settings`) reaches the block as the `launch` prop.
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const CODERAY = 'CodeRay permission mode';
const PROJECT = 'Project permission mode';
const CLAUDE = 'Claude account for this project';
const CODEX = 'Codex account for this project';
const OPENCODE = 'opencode account for this project';

const CLI = "Use the CLI's own settings";
const EDITS = 'Allow edits, ask before commands';
const ALL = 'Allow everything';
const SAME = 'Same as CodeRay';
const ACTIVE = "Engine's active account";

// The shape the settings snapshot carries per engine (`accounts.engines`).
const ACCOUNTS: EngineAccountsView[] = [
  { engine: 'claude', activeId: 'acc-personal', accounts: [{ id: 'acc-personal', email: 'me@home.dev', plan: 'Pro', createdAt: 1 }, { id: 'acc-work', email: 'me@corp.dev', plan: 'Max', createdAt: 2 }] },
  { engine: 'codex', activeId: 'cx-2', accounts: [{ id: 'cx-1', email: 'a@x.dev', createdAt: 1 }, { id: 'cx-2', email: 'b@x.dev', plan: 'Plus', createdAt: 2 }] },
  { engine: 'opencode', activeId: null, accounts: [{ id: 'oc-1', email: 'work profile', createdAt: 1 }] },
];

const viewOf = (ide: LaunchSettings, project: LaunchSettings): LaunchSettingsView => ({
  ide,
  project,
  effective: { permission: project.permission ?? ide.permission ?? 'cli', defaultAccounts: { ...ide.defaultAccounts, ...project.defaultAccounts } },
});

const save = (level: 'ide' | 'project', settings: LaunchSettings) => ({ type: 'launch.settings.save', requestId: expect.stringMatching(/.+/), level, settings });

const begins = (text: string) => expect.stringMatching(new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

function mountBlock(ide: LaunchSettings, project: LaunchSettings) {
  let launch = viewOf(ide, project);
  const send = vi.fn<(message: BoardClientMessage) => void>();
  const Page = () => <SessionsBlock launch={launch} accounts={ACCOUNTS} send={send} />;
  const screen = mountTree(<Page />);

  const select = (label: string): Host => {
    const control = screen.find((host) => host.tag === 'select' && host.props['aria-label'] === label);
    if (!control) throw new Error(`no <select aria-label="${label}"> in the block`);
    return control;
  };
  const options = (label: string) => descendants(select(label)).filter((host) => host.tag === 'option');
  const valueOf = (option: Host) => String(option.props.value ?? textOf(option));
  const optionTexts = (label: string): string[] => options(label).map(textOf);
  const selectedText = (label: string): string => {
    const control = select(label);
    const current = String(control.props.value ?? control.props.defaultValue ?? '');
    const option = options(label).find((candidate) => valueOf(candidate) === current);
    return option ? textOf(option) : '(no option matches the select value)';
  };

  /** Picks the option that starts with `text`; returns what the block sent, as the core would receive it, and then answers like the core: the saved level becomes the block's new props. */
  const choose = (label: string, text: string): unknown[] => {
    const before = send.mock.calls.length;
    const option = options(label).find((candidate) => textOf(candidate).startsWith(text));
    if (!option) throw new Error(`<select aria-label="${label}"> has no option starting with "${text}"`);
    screen.type(select(label), valueOf(option));
    const sent = send.mock.calls.slice(before).map(([message]) => JSON.parse(JSON.stringify(message)) as BoardClientMessage);
    for (const message of sent) {
      if (message.type !== 'launch.settings.save') continue;
      launch = viewOf(message.level === 'ide' ? message.settings : launch.ide, message.level === 'project' ? message.settings : launch.project);
    }
    return sent;
  };

  return { send, optionTexts, selectedText, choose, text: () => textOf(screen.tree) };
}

describe('SessionsBlock', () => {
  it("saves the project's permission mode", () => {
    const { send, optionTexts, selectedText, choose, text } = mountBlock({}, { defaultAccounts: { claude: 'acc-work' } });

    expect(send).not.toHaveBeenCalled();
    expect(text()).toMatch(/running sessions/i);
    expect([optionTexts(CODERAY), optionTexts(PROJECT).sort(), selectedText(CODERAY), selectedText(PROJECT)]).toEqual([
      [CLI, EDITS, ALL], [ALL, CLI, EDITS, SAME].sort(), CLI, SAME,
    ]);

    expect(choose(PROJECT, EDITS)).toEqual([save('project', { permission: 'edits', defaultAccounts: { claude: 'acc-work' } })]);
    expect([selectedText(PROJECT), selectedText(CODERAY)]).toEqual([EDITS, CLI]);

    expect(choose(CODERAY, ALL)).toEqual([save('ide', { permission: 'all' })]);
    expect([selectedText(CODERAY), selectedText(PROJECT)]).toEqual([ALL, EDITS]);
  });

  it('Same as CodeRay removes the project value', () => {
    const { send, selectedText, choose } = mountBlock({ permission: 'edits' }, { permission: 'all', defaultAccounts: { claude: 'acc-work' } });

    expect([selectedText(CODERAY), selectedText(PROJECT)]).toEqual([EDITS, ALL]);
    expect(choose(PROJECT, SAME)).toEqual([save('project', { defaultAccounts: { claude: 'acc-work' } })]);
    expect([selectedText(PROJECT), selectedText(CODERAY), send.mock.calls.length]).toEqual([SAME, EDITS, 1]);
  });

  it('saves a default account per engine', () => {
    const { optionTexts, selectedText, choose } = mountBlock({}, { permission: 'edits', defaultAccounts: { claude: 'acc-work' } });

    expect([selectedText(CLAUDE), selectedText(CODEX), selectedText(OPENCODE)]).toEqual([begins('me@corp.dev'), begins(ACTIVE), begins(ACTIVE)]);
    expect(optionTexts(CODEX)).toHaveLength(4);
    expect(optionTexts(CODEX)).toEqual(expect.arrayContaining([begins(ACTIVE), begins('System'), begins('a@x.dev'), begins('b@x.dev')]));

    expect(choose(CODEX, 'b@x.dev')).toEqual([save('project', { permission: 'edits', defaultAccounts: { claude: 'acc-work', codex: 'cx-2' } })]);
    expect(choose(OPENCODE, 'System')).toEqual([save('project', { permission: 'edits', defaultAccounts: { claude: 'acc-work', codex: 'cx-2', opencode: null } })]);
    expect(choose(CLAUDE, ACTIVE)).toEqual([save('project', { permission: 'edits', defaultAccounts: { codex: 'cx-2', opencode: null } })]);
    expect([selectedText(CLAUDE), selectedText(CODEX), selectedText(OPENCODE)]).toEqual([begins(ACTIVE), begins('b@x.dev'), begins('System')]);
  });

  it('shows saved after the settings come back', () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args), clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => globalThis.clearTimeout(id) });
    try {
      const { choose, text } = mountBlock({}, {});
      const saved = () => text().includes('Saved');

      expect(saved()).toBe(false);
      choose(PROJECT, EDITS);
      expect(saved()).toBe(true);
      vi.advanceTimersByTime(1_999);
      expect(saved()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(saved()).toBe(false);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('opens on the sessions category', () => {
    expect([loadCategory(undefined), loadCategory(memoryStorage()), loadCategory(blockedStorage())]).toEqual(['sessions', 'sessions', 'sessions']);
  });
});
