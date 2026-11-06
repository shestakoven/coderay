import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CardRecord, EngineId, PermissionChoice } from '@ide/protocol';
import { accountHome, SYSTEM_HOME } from '../../src/accounts/account-homes';
import { cardLaunch, CODEX_EDITS_NOTE, LaunchError, type CardCommands, type CardLaunchInput } from '../../src/board/card-launch';

const SESSION = '3f2b8c1e-6a4d-4e7b-9c10-5d2a7e8f9b01';
const SETTINGS = '/run/board/0123456789abcdef.settings.json';
const NOTIFY = ['/usr/bin/node', '/app/hook/board-notify.mjs', '/run/board/0123456789abcdef.hook.json'];
const NOTIFY_ARG = 'notify=["/usr/bin/node","/app/hook/board-notify.mjs","/run/board/0123456789abcdef.hook.json"]';
const ROOT = '/work/project';

const commands: CardCommands = {
  claude: { command: '/usr/bin/node', args: ['/fake/claude.js'] },
  codex: { command: '/usr/bin/node', args: ['/fake/codex.js'] },
  opencode: { command: '/usr/bin/node', args: ['/fake/opencode.js'] },
  shell: '/bin/zsh',
};

const card = (over: Partial<CardRecord>): CardRecord => ({
  id: '0123456789abcdef', title: 'Fix login', titleSource: 'default', engine: 'claude', accountId: null, model: null, permission: 'cli', engineSessionId: null, workTop: null, createdAt: 1_000, ...over,
});

function launch(over: Partial<CardRecord>, extra: Partial<CardLaunchInput> = {}) {
  return cardLaunch({ card: card(over), resume: false, root: ROOT, commands, home: SYSTEM_HOME, claudeSettingsPath: SETTINGS, codexNotify: NOTIFY, ...extra });
}

describe('cardLaunch', () => {
  it('new claude', () => {
    expect(launch({ engine: 'claude', engineSessionId: SESSION })).toMatchObject({
      kind: 'board', title: 'claude', file: '/usr/bin/node', cwd: ROOT, args: ['/fake/claude.js', '--session-id', SESSION, '--settings', SETTINGS],
    });
  });

  it('resumed claude', () => {
    const result = launch({ engine: 'claude', engineSessionId: SESSION, model: 'opus', permission: 'edits' }, { resume: true });
    expect(result).toMatchObject({
      kind: 'board', title: 'claude', file: '/usr/bin/node', cwd: ROOT,
      args: ['/fake/claude.js', '--resume', SESSION, '--model', 'opus', '--permission-mode', 'acceptEdits', '--settings', SETTINGS],
    });
  });

  it('resumed codex', () => {
    const result = launch({ engine: 'codex', engineSessionId: SESSION, model: 'codex:gpt-5.1', permission: 'edits' }, { resume: true });
    expect(result).toMatchObject({
      kind: 'board', title: 'codex', file: '/usr/bin/node', cwd: ROOT,
      args: ['/fake/codex.js', 'resume', SESSION, '-m', 'gpt-5.1', '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', '-c', NOTIFY_ARG],
    });
  });

  it("a codex card under an account keeps the account's flags, a System card has none", () => {
    const home = accountHome('codex', '/accounts/codex/work');
    const flags = [...home.args];
    expect(flags).not.toEqual([]);

    const resumed = launch({ engine: 'codex', engineSessionId: SESSION, model: 'codex:gpt-5.1', permission: 'edits' }, { resume: true, home });
    expect(resumed.args).toEqual([
      '/fake/codex.js', 'resume', SESSION, ...flags, '-m', 'gpt-5.1', '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', '-c', NOTIFY_ARG,
    ]);
    expect(launch({ engine: 'codex' }, { home }).args).toEqual(['/fake/codex.js', ...flags, '-c', NOTIFY_ARG]);
    expect(launch({ engine: 'codex' }).args).toEqual(['/fake/codex.js', '-c', NOTIFY_ARG]);
    expect(resumed.baseEnv?.CODEX_HOME).toBe('/accounts/codex/work');
  });

  it('resumed opencode', () => {
    const result = launch({ engine: 'opencode', engineSessionId: 'ses_abc123', model: 'opencode:anthropic/claude-sonnet-4-5', permission: 'all' }, { resume: true });
    expect(result).toMatchObject({
      kind: 'board', title: 'opencode', file: '/usr/bin/node', cwd: ROOT, args: ['/fake/opencode.js', '-s', 'ses_abc123', '-m', 'anthropic/claude-sonnet-4-5', '--auto'],
    });
  });

  it('passes the bare model the CLI takes, whichever form the card keeps', () => {
    const modelOf = (engine: EngineId, model: string) => {
      const args = launch({ engine, model, engineSessionId: engine === 'claude' ? SESSION : null }).args ?? [];
      const at = args.findIndex((arg) => arg === '-m' || arg === '--model');
      return args.slice(at, at + 2);
    };
    expect(modelOf('claude', 'sonnet')).toEqual(['--model', 'sonnet']);
    expect(modelOf('claude', 'claude:claude-opus-4-1')).toEqual(['--model', 'claude-opus-4-1']);
    expect(modelOf('codex', 'codex:gpt-6-luna')).toEqual(['-m', 'gpt-6-luna']);
    expect(modelOf('opencode', 'opencode:openrouter/anthropic/claude-3.5:beta')).toEqual(['-m', 'openrouter/anthropic/claude-3.5:beta']);
  });

  it("refuses a model of another engine", () => {
    const cells: [EngineId, string][] = [['claude', 'codex:gpt-6-luna'], ['codex', 'sonnet'], ['codex', 'opencode:opencode/big'], ['opencode', 'codex:gpt-6-luna']];
    for (const [engine, model] of cells) {
      const attempt = () => launch({ engine, model, engineSessionId: engine === 'claude' ? SESSION : null });
      expect(attempt, `${engine} ${model}`).toThrow(LaunchError);
      expect(attempt, `${engine} ${model}`).toThrow('That model belongs to another engine.');
    }
    expect(() => launch({ engine: 'claude', model: '-p', engineSessionId: SESSION })).toThrow('That model name is not valid.');
  });

  it('codex edits maps to workspace-write and on-request', () => {
    expect(launch({ engine: 'codex', permission: 'edits' }).args).toEqual(['/fake/codex.js', '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', '-c', NOTIFY_ARG]);
    expect(CODEX_EDITS_NOTE).toBe('Codex has no exact match: edits inside the workspace are allowed, and Codex asks for commands only when it decides to.');
  });

  it('shell', () => {
    expect(launch({ engine: 'shell' })).toMatchObject({ kind: 'board', title: 'Terminal', file: '/bin/zsh', cwd: ROOT, args: ['-l'], stopSignal: 'SIGHUP' });
  });

  it('permission choices map per engine', () => {
    const argsFor: Record<EngineId, (permission: string[]) => string[]> = {
      claude: (permission) => ['/fake/claude.js', '--session-id', SESSION, ...permission, '--settings', SETTINGS],
      codex: (permission) => ['/fake/codex.js', ...permission, '-c', NOTIFY_ARG],
      opencode: (permission) => ['/fake/opencode.js', ...permission],
    };
    const cells: [EngineId, PermissionChoice, string[]][] = [
      ['claude', 'cli', []],
      ['claude', 'edits', ['--permission-mode', 'acceptEdits']],
      ['claude', 'all', ['--dangerously-skip-permissions']],
      ['codex', 'cli', []],
      ['codex', 'edits', ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request']],
      ['codex', 'all', ['--dangerously-bypass-approvals-and-sandbox']],
      ['opencode', 'cli', []],
      ['opencode', 'edits', []],
      ['opencode', 'all', ['--auto']],
    ];
    for (const [engine, permission, flags] of cells) {
      const result = launch({ engine, permission, engineSessionId: engine === 'claude' ? SESSION : null });
      expect(result.args, `${engine} ${permission}`).toEqual(argsFor[engine](flags));
    }

    const config = (permission: PermissionChoice) => launch({ engine: 'opencode', permission }).baseEnv?.OPENCODE_CONFIG_CONTENT;
    expect(config('edits')).toBe('{"permission":{"edit":"allow","bash":"ask"}}');
    expect([config('cli'), config('all')]).toEqual([undefined, undefined]);
  });

  it("the account's environment replaces the core's", () => {
    vi.stubEnv('CLAUDECODE', '1');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/core/claude');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-core');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const dir = '/accounts/claude/work';

    const { baseEnv } = launch({ engine: 'claude', engineSessionId: SESSION }, { home: accountHome('claude', dir) });

    expect([baseEnv?.CLAUDE_CONFIG_DIR, baseEnv?.CLAUDECODE, baseEnv?.ANTHROPIC_API_KEY, baseEnv?.PATH]).toEqual([dir, undefined, undefined, process.env.PATH]);

    vi.stubEnv('OPENAI_API_KEY', 'sk-core');
    const profile = launch({ engine: 'opencode' }, { home: accountHome('opencode', '/profiles/work') }).baseEnv;
    expect([profile?.XDG_DATA_HOME, profile?.OPENAI_API_KEY]).toEqual(['/profiles/work/data', undefined]);
  });

  it('refuses to resume without a session id', () => {
    for (const engine of ['claude', 'codex', 'opencode'] as const) {
      const attempt = () => launch({ engine, engineSessionId: null }, { resume: true });
      expect(attempt, engine).toThrow(LaunchError);
      expect(attempt, engine).toThrow('Nothing to resume for this card.');
    }
  });

  it('refuses an engine that is not installed', () => {
    const claudeOnly: CardCommands = { claude: commands.claude, shell: commands.shell };
    for (const engine of ['codex', 'opencode'] as const) {
      const attempt = () => launch({ engine }, { commands: claudeOnly });
      expect(attempt, engine).toThrow(LaunchError);
      expect(attempt, engine).toThrow(`${engine} is not installed.`);
    }
  });
});
