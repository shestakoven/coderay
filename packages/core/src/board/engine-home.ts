import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EngineId } from '@ide/protocol';
import type { AccountHome } from '../accounts/account-homes';

/** Where the engine keeps its sessions under a home: the account's own, or for the System account the owner's. An empty variable counts as unset. */
export function engineHome(engine: EngineId, home: AccountHome, env: NodeJS.ProcessEnv = process.env): string {
  if (engine === 'claude') return home.dir ?? (env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
  if (engine === 'codex') return home.dir ?? (env.CODEX_HOME || join(homedir(), '.codex'));
  return join(home.env.XDG_DATA_HOME || env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode');
}

/** opencode's copy of the models.dev catalog under a home, where each model's context limit is. */
export function opencodeModelsPath(home: AccountHome, env: NodeJS.ProcessEnv = process.env): string {
  return join(home.env.XDG_CACHE_HOME || env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'opencode', 'models.json');
}
