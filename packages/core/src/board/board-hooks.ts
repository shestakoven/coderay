import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BOARD_EVENT_SCRIPT, BOARD_NOTIFY_SCRIPT } from '../hook/board-scripts';
import { writeFileNoFollow } from '../mcp/config';
import { nodeExecutable } from '../node-exec';

const BOARD_EVENT_TIMEOUT_S = 10;
const RUN_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

const hookPaths = (runDir: string, cardId: string) => ({
  configPath: join(runDir, `board-${cardId}.hook.json`),
  claudeSettingsPath: join(runDir, `board-${cardId}.settings.json`),
  claudeMcpPath: join(runDir, `board-${cardId}.mcp.json`),
});

/** Where a claude card's coderay server config goes; it is rewritten with the token of each launch. */
export const boardMcpConfigPath = (runDir: string, cardId: string): string => hookPaths(runDir, cardId).claudeMcpPath;

/** The files a card's agent reports through: claude's settings, and the config both agents' scripts read; codex takes its notify command as an argument. `chain` is the owner's own codex notify, which the card's one replaces. */
export function writeBoardHookFiles(
  runDir: string, cardId: string, target: { url: string; secret: string }, chain: readonly string[] | null = null,
): { claudeSettingsPath: string; codexNotify: string[] } {
  mkdirSync(runDir, { recursive: true });
  chmodSync(runDir, RUN_DIR_MODE);
  const { configPath, claudeSettingsPath } = hookPaths(runDir, cardId);
  writeFileNoFollow(configPath, JSON.stringify({ url: target.url, secret: target.secret, cardId, ...(chain === null ? {} : { chain }) }), PRIVATE_FILE_MODE);
  const nodePath = nodeExecutable();
  const group = { hooks: [{ type: 'command', command: nodePath, args: [BOARD_EVENT_SCRIPT, configPath], timeout: BOARD_EVENT_TIMEOUT_S }] };
  const hooks = {
    SessionStart: [group],
    UserPromptSubmit: [group],
    PostToolUse: [{ matcher: '*', ...group }],
    Notification: [{ matcher: 'permission_prompt', ...group }],
    Stop: [group],
  };
  // Unless allowed, claude asks before each coderay tool call.
  writeFileNoFollow(claudeSettingsPath, JSON.stringify({ hooks, permissions: { allow: ['mcp__coderay'] } }), PRIVATE_FILE_MODE);
  return { claudeSettingsPath, codexNotify: [nodePath, BOARD_NOTIFY_SCRIPT, configPath] };
}

export function removeBoardHookFiles(runDir: string, cardId: string): void {
  for (const path of Object.values(hookPaths(runDir, cardId))) rmSync(path, { force: true });
}
