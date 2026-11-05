import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BOARD_EVENT_SCRIPT, BOARD_NOTIFY_SCRIPT } from '../hook/board-scripts';
import { writeFileNoFollow } from '../mcp/config';
import { nodeExecutable } from '../node-exec';

const BOARD_EVENT_TIMEOUT_S = 10;
const RUN_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

/** The files a card's agent reports through: claude's settings, and the config both agents' scripts read; codex takes its notify command as an argument. */
export function writeBoardHookFiles(
  runDir: string, cardId: string, target: { url: string; secret: string },
): { claudeSettingsPath: string; codexNotify: string[] } {
  mkdirSync(runDir, { recursive: true });
  chmodSync(runDir, RUN_DIR_MODE);
  const configPath = join(runDir, `board-${cardId}.hook.json`);
  const claudeSettingsPath = join(runDir, `board-${cardId}.settings.json`);
  writeFileNoFollow(configPath, JSON.stringify({ url: target.url, secret: target.secret, cardId }), PRIVATE_FILE_MODE);
  const nodePath = nodeExecutable();
  const group = { hooks: [{ type: 'command', command: nodePath, args: [BOARD_EVENT_SCRIPT, configPath], timeout: BOARD_EVENT_TIMEOUT_S }] };
  const hooks = {
    UserPromptSubmit: [group],
    PostToolUse: [{ matcher: '*', ...group }],
    Notification: [{ matcher: 'permission_prompt', ...group }],
    Stop: [group],
  };
  writeFileNoFollow(claudeSettingsPath, JSON.stringify({ hooks }), PRIVATE_FILE_MODE);
  return { claudeSettingsPath, codexNotify: [nodePath, BOARD_NOTIFY_SCRIPT, configPath] };
}
