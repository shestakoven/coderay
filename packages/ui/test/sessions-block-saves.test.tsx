import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardClientMessage, EngineAccountsView, LaunchSettings, LaunchSettingsView } from '@ide/protocol';
import { SessionsBlock } from '../src/settings/SessionsBlock';
import { descendants, mountTree, textOf, type Host } from './fake-tree';
import { isCheckbox, toggleEvent } from './checkbox';

// What a save does before the core answers it: the level waits, a failure shows in the block, and a second change builds on the first.
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), ...(await import('./fake-tree')).hooks }));

const CODERAY = 'CodeRay permission mode';
const PROJECT = 'Project permission mode';
const CLAUDE = 'Claude account for this project';

const ACCOUNTS: EngineAccountsView[] = [
  { engine: 'claude', activeId: 'acc-personal', accounts: [{ id: 'acc-personal', email: 'me@home.dev', createdAt: 1 }, { id: 'acc-work', email: 'me@corp.dev', createdAt: 2 }] },
];

const viewOf = (ide: LaunchSettings, project: LaunchSettings): LaunchSettingsView => ({
  ide,
  project,
  effective: { permission: project.permission ?? ide.permission ?? 'cli', defaultAccounts: { ...ide.defaultAccounts, ...project.defaultAccounts }, hiddenEngines: project.hiddenEngines ?? ide.hiddenEngines ?? [] },
});

afterEach(() => {
  vi.useRealTimers();
});

function mountBlock(ide: LaunchSettings, project: LaunchSettings, delivered = true) {
  const state: { launch: LaunchSettingsView; error: { requestId: string | null; message: string } | null } = { launch: viewOf(ide, project), error: null };
  const send = vi.fn<(message: BoardClientMessage) => boolean>(() => delivered);
  const Page = () => <SessionsBlock launch={state.launch} accounts={ACCOUNTS} send={send} error={state.error} />;
  const screen = mountTree(<Page />);
  const select = (label: string): Host => screen.find((host) => host.tag === 'select' && host.props['aria-label'] === label)!;
  const pick = (label: string, value: string) => screen.type(select(label), value);
  const saves = () => send.mock.calls.map(([message]) => message).filter((message) => message.type === 'launch.settings.save');
  const alerts = () => screen.all((host) => host.props.role === 'alert').map(textOf);
  const optionTexts = (label: string) => descendants(select(label)).filter((host) => host.tag === 'option').map(textOf);
  const toggleAgent = () => {
    const box = screen.find(isCheckbox)!;
    screen.fire(box, toggleEvent(box));
  };
  return { state, send, select, pick, saves, alerts, optionTexts, toggleAgent };
}

describe('SessionsBlock saves', () => {
  it('holds the level until the core answers', () => {
    const { state, select, pick } = mountBlock({}, {});

    pick(PROJECT, 'edits');

    expect([select(PROJECT).props.disabled, select(CLAUDE).props.disabled, select(CODERAY).props.disabled, select(PROJECT).props.value]).toEqual([true, true, false, 'edits']);
    state.launch = viewOf({}, { permission: 'edits' });
    expect([select(PROJECT).props.disabled, select(CLAUDE).props.disabled, select(PROJECT).props.value]).toEqual([false, false, 'edits']);
  });

  it("shows the core's refusal next to the block and gives the saved value back", () => {
    const { state, select, pick, saves, alerts } = mountBlock({}, { permission: 'all' });

    pick(PROJECT, 'edits');
    const [sent] = saves();
    state.error = { requestId: 'another-request', message: 'unrelated' };
    expect(alerts()).toEqual([]);
    state.error = { requestId: sent!.type === 'launch.settings.save' ? sent!.requestId : '', message: 'the settings file is read only' };

    expect(alerts()).toEqual([expect.stringContaining('the settings file is read only')]);
    expect([select(PROJECT).props.disabled, select(PROJECT).props.value]).toEqual([false, 'all']);
  });

  it('says when the save could not be sent', () => {
    const { select, pick, alerts } = mountBlock({}, {}, false);

    pick(CODERAY, 'all');

    expect(alerts()).toEqual([expect.stringMatching(/not connected/i)]);
    expect([select(CODERAY).props.disabled, select(CODERAY).props.value]).toEqual([false, 'cli']);
  });

  it('builds the next save at a level from the one the core has not answered', () => {
    vi.useFakeTimers();
    const { select, pick, saves, alerts } = mountBlock({}, { defaultAccounts: { claude: 'acc-work' } });

    pick(PROJECT, 'edits');
    vi.advanceTimersByTime(14_999);
    expect(select(CLAUDE).props.disabled).toBe(true);
    vi.advanceTimersByTime(1);
    expect([select(CLAUDE).props.disabled, alerts()]).toEqual([false, [expect.stringMatching(/did not answer/i)]]);

    pick(CLAUDE, 'system');

    expect(saves().map((message) => (message.type === 'launch.settings.save' ? message.settings : null))).toEqual([
      { permission: 'edits', defaultAccounts: { claude: 'acc-work' } },
      { permission: 'edits', defaultAccounts: { claude: null } },
    ]);
  });

  it("names what the project's inherited choices resolve to", () => {
    const { select, optionTexts } = mountBlock({ permission: 'edits', defaultAccounts: { claude: 'acc-work' } }, {});

    expect(textOf(select(PROJECT).parent!)).toContain('Now: Allow edits, ask before commands');
    expect(optionTexts(CLAUDE)[0]).toBe('Same as CodeRay (me@corp.dev)');
  });

  it('takes one agent change at a time: the next waits for the core to answer the last', () => {
    const { state, toggleAgent, saves } = mountBlock({}, {});
    const hiddenSent = () => saves().map((message) => (message.type === 'launch.settings.save' ? message.settings.hiddenEngines : null));

    toggleAgent();
    toggleAgent();
    expect(hiddenSent()).toEqual([['claude']]);

    state.launch = viewOf({ hiddenEngines: ['claude'] }, {});
    toggleAgent();
    expect(hiddenSent()).toEqual([['claude'], []]);
  });
});
