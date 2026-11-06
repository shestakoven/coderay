import { parseModelId, type CardRecord, type EngineId, type PermissionChoice } from '@ide/protocol';
import type { AccountHome } from '../accounts/account-homes';
import { claudeEnv, claudeUnder, type ClaudeCommand } from '../agent/claude-process';
import { codexEnv, codexUnder, type CodexCommand } from '../agent/codex/command';
import { opencodeEnv, opencodeUnder, type OpencodeCommand } from '../agent/opencode/command';
import { writeFileNoFollow } from '../mcp/config';
import type { TerminalLaunch } from '../terminal/terminal-service';

export interface CardCommands {
  claude: ClaudeCommand;
  codex?: CodexCommand;
  opencode?: OpencodeCommand;
  shell: string;
}

/** The card's coderay server: its url, the token minted for this launch, and where claude reads it from. */
export interface CardMcp {
  url: string;
  token: string;
  claudeConfigPath: string;
}

export interface CardLaunchInput {
  card: CardRecord;
  resume: boolean;
  root: string;
  commands: CardCommands;
  home: AccountHome;
  claudeSettingsPath: string;
  codexNotify: readonly string[];
  mcp: CardMcp | null;
}

export const PERMISSION_ARGS: Record<EngineId, Record<PermissionChoice, readonly string[]>> = {
  claude: { cli: [], edits: ['--permission-mode', 'acceptEdits'], all: ['--dangerously-skip-permissions'] },
  codex: {
    cli: [],
    edits: ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'],
    all: ['--dangerously-bypass-approvals-and-sandbox'],
  },
  opencode: { cli: [], edits: [], all: ['--auto'] },
};

export { CODEX_EDITS_NOTE } from '@ide/protocol';

export const OPENCODE_EDITS_CONFIG = '{"permission":{"edit":"allow","bash":"ask"}}';

export const CODEX_MCP_TOKEN_ENV = 'CODERAY_MCP_TOKEN';
const CODEX_TOOL_TIMEOUT_S = 86_400;
const PRIVATE_FILE_MODE = 0o600;

const authorization = (mcp: CardMcp): Record<string, string> => ({ Authorization: `Bearer ${mcp.token}` });

/** opencode's one inline config: the coderay server and its tools allowed, plus the edits choice's permissions; null when there is nothing to add. */
export function opencodeInlineConfig(permission: PermissionChoice, mcp: CardMcp | null): string | null {
  const edits = permission === 'edits';
  if (mcp === null) return edits ? OPENCODE_EDITS_CONFIG : null;
  return JSON.stringify({
    mcp: { coderay: { type: 'remote', url: mcp.url, headers: authorization(mcp), enabled: true } },
    permission: { 'coderay_*': 'allow', ...(edits ? { edit: 'allow', bash: 'ask' } : {}) },
  });
}

export class LaunchError extends Error {}

type EngineLaunch = Pick<TerminalLaunch, 'file' | 'args' | 'baseEnv'>;

function resumeId(card: CardRecord, resume: boolean): string | null {
  if (!resume) return null;
  if (card.engineSessionId === null) throw new LaunchError('Nothing to resume for this card.');
  return card.engineSessionId;
}

const CLAUDE_PREFIX = 'claude:';

// The card keeps the model as the dialog sent it, prefixed for codex and opencode; their CLIs take the bare name.
function modelArgs(card: CardRecord, flag: string): string[] {
  if (card.model === null) return [];
  const value = card.engine === 'claude' && card.model.startsWith(CLAUDE_PREFIX) ? card.model.slice(CLAUDE_PREFIX.length) : card.model;
  const ref = parseModelId(value);
  if (ref === null) throw new LaunchError('That model name is not valid.');
  if (ref.engine !== card.engine) throw new LaunchError('That model belongs to another engine.');
  return [flag, ref.model];
}

function claudeLaunch({ card, resume, commands, home, claudeSettingsPath, mcp }: CardLaunchInput): EngineLaunch {
  const base = claudeUnder(commands.claude, home);
  const id = card.engineSessionId;
  if (id === null) throw new LaunchError(resume ? 'Nothing to resume for this card.' : 'A claude card has no session id.');
  const model = modelArgs(card, '--model');
  if (mcp !== null) {
    const coderay = { type: 'http', url: mcp.url, headers: authorization(mcp) };
    writeFileNoFollow(mcp.claudeConfigPath, JSON.stringify({ mcpServers: { coderay } }), PRIVATE_FILE_MODE);
  }
  return {
    file: base.command,
    args: [
      ...base.args, resume ? '--resume' : '--session-id', id, ...model, ...PERMISSION_ARGS.claude[card.permission], '--settings', claudeSettingsPath,
      // Variadic: it stays last so that it takes no other argument.
      ...(mcp === null ? [] : ['--mcp-config', mcp.claudeConfigPath]),
    ],
    baseEnv: claudeEnv(base),
  };
}

function codexMcpArgs(mcp: CardMcp): string[] {
  const values: [string, string][] = [
    // codex asks before a tool without readOnlyHint.
    ['url', JSON.stringify(`${mcp.url}?readOnlyHints=1`)],
    ['bearer_token_env_var', JSON.stringify(CODEX_MCP_TOKEN_ENV)],
    ['tool_timeout_sec', String(CODEX_TOOL_TIMEOUT_S)],
    ['default_tools_approval_mode', JSON.stringify('approve')],
  ];
  return values.flatMap(([key, value]) => ['-c', `mcp_servers.coderay.${key}=${value}`]);
}

function codexLaunch({ card, resume, commands, home, codexNotify, mcp }: CardLaunchInput): EngineLaunch {
  if (commands.codex === undefined) throw new LaunchError('codex is not installed.');
  const id = resumeId(card, resume);
  const base = codexUnder(commands.codex, home);
  const model = modelArgs(card, '-m');
  return {
    file: base.command,
    args: [
      ...base.args, ...(id === null ? [] : ['resume', id]), ...(base.flags ?? []), ...model, ...PERMISSION_ARGS.codex[card.permission],
      '-c', `notify=${JSON.stringify(codexNotify)}`, ...(mcp === null ? [] : codexMcpArgs(mcp)),
    ],
    baseEnv: codexEnv(base, mcp === null ? {} : { [CODEX_MCP_TOKEN_ENV]: mcp.token }),
  };
}

function opencodeLaunch({ card, resume, commands, home, mcp }: CardLaunchInput): EngineLaunch {
  if (commands.opencode === undefined) throw new LaunchError('opencode is not installed.');
  const id = resumeId(card, resume);
  const base = opencodeUnder(commands.opencode, home);
  const model = modelArgs(card, '-m');
  const config = opencodeInlineConfig(card.permission, mcp);
  const extra: Record<string, string> = config === null ? {} : { OPENCODE_CONFIG_CONTENT: config };
  return {
    file: base.command,
    args: [...base.args, ...(id === null ? [] : ['-s', id]), ...model, ...PERMISSION_ARGS.opencode[card.permission]],
    baseEnv: opencodeEnv(base, extra),
  };
}

export function cardLaunch(input: CardLaunchInput): TerminalLaunch {
  const { card, root, commands } = input;
  // A login shell ignores SIGTERM.
  if (card.engine === 'shell') return { kind: 'board', title: 'Terminal', file: commands.shell, args: ['-l'], cwd: root, env: {}, stopSignal: 'SIGHUP' };
  const launch = card.engine === 'claude' ? claudeLaunch(input) : card.engine === 'codex' ? codexLaunch(input) : opencodeLaunch(input);
  return { kind: 'board', title: card.engine, cwd: root, env: {}, ...launch };
}
