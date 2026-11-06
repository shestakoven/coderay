import type { CardRecord, EngineId, PermissionChoice } from '@ide/protocol';
import type { AccountHome } from '../accounts/account-homes';
import { claudeEnv, claudeUnder, type ClaudeCommand } from '../agent/claude-process';
import { codexEnv, codexUnder, type CodexCommand } from '../agent/codex/command';
import { opencodeEnv, opencodeUnder, type OpencodeCommand } from '../agent/opencode/command';
import type { TerminalLaunch } from '../terminal/terminal-service';

export interface CardCommands {
  claude: ClaudeCommand;
  codex?: CodexCommand;
  opencode?: OpencodeCommand;
  shell: string;
}

export interface CardLaunchInput {
  card: CardRecord;
  resume: boolean;
  root: string;
  commands: CardCommands;
  home: AccountHome;
  claudeSettingsPath: string;
  codexNotify: readonly string[];
}

export const PERMISSION_ARGS: Record<EngineId, Record<PermissionChoice, readonly string[]>> = {
  claude: { cli: [], edits: ['--permission-mode', 'acceptEdits'], all: ['--dangerously-skip-permissions'] },
  codex: {
    cli: [],
    edits: ['--ask-for-approval', 'untrusted', '--sandbox', 'workspace-write'],
    all: ['--dangerously-bypass-approvals-and-sandbox'],
  },
  opencode: { cli: [], edits: [], all: ['--auto'] },
};

export const OPENCODE_EDITS_CONFIG = '{"permission":{"edit":"allow","bash":"ask"}}';

export class LaunchError extends Error {}

type EngineLaunch = Pick<TerminalLaunch, 'file' | 'args' | 'baseEnv'>;

function resumeId(card: CardRecord, resume: boolean): string | null {
  if (!resume) return null;
  if (card.engineSessionId === null) throw new LaunchError('Nothing to resume for this card.');
  return card.engineSessionId;
}

function claudeLaunch({ card, resume, commands, home, claudeSettingsPath }: CardLaunchInput): EngineLaunch {
  const base = claudeUnder(commands.claude, home);
  const id = card.engineSessionId;
  if (id === null) throw new LaunchError(resume ? 'Nothing to resume for this card.' : 'A claude card has no session id.');
  const model = card.model === null ? [] : ['--model', card.model];
  return {
    file: base.command,
    args: [...base.args, resume ? '--resume' : '--session-id', id, ...model, ...PERMISSION_ARGS.claude[card.permission], '--settings', claudeSettingsPath],
    baseEnv: claudeEnv(base),
  };
}

function codexLaunch({ card, resume, commands, home, codexNotify }: CardLaunchInput): EngineLaunch {
  if (commands.codex === undefined) throw new LaunchError('codex is not installed.');
  const id = resumeId(card, resume);
  const base = codexUnder(commands.codex, home);
  const model = card.model === null ? [] : ['-m', card.model];
  return {
    file: base.command,
    args: [
      ...base.args, ...(id === null ? [] : ['resume', id]), ...(base.flags ?? []), ...model, ...PERMISSION_ARGS.codex[card.permission],
      '-c', `notify=${JSON.stringify(codexNotify)}`,
    ],
    baseEnv: codexEnv(base),
  };
}

function opencodeLaunch({ card, resume, commands, home }: CardLaunchInput): EngineLaunch {
  if (commands.opencode === undefined) throw new LaunchError('opencode is not installed.');
  const id = resumeId(card, resume);
  const base = opencodeUnder(commands.opencode, home);
  const model = card.model === null ? [] : ['-m', card.model];
  const extra: Record<string, string> = card.permission === 'edits' ? { OPENCODE_CONFIG_CONTENT: OPENCODE_EDITS_CONFIG } : {};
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
