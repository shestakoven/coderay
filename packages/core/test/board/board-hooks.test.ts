import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { writeBoardHookFiles } from '../../src/board/board-hooks';
import { tempDir } from '../helpers';

const BOARD_EVENT_SCRIPT = fileURLToPath(new URL('../../src/hook/board-event.mjs', import.meta.url));
const BOARD_NOTIFY_SCRIPT = fileURLToPath(new URL('../../src/hook/board-notify.mjs', import.meta.url));
const CARD = '0123456789abcdef';
const TARGET = { url: 'http://127.0.0.1:4321/board-event', secret: 'board-secret-9f3a' };

function write() {
  const dir = tempDir('ide-board-hooks-');
  const files = writeBoardHookFiles(dir, CARD, TARGET);
  const configs = readdirSync(dir).map((name) => join(dir, name)).filter((path) => path !== files.claudeSettingsPath);
  expect(configs).toHaveLength(1);
  return { ...files, config: configs[0] as string };
}

describe('writeBoardHookFiles', () => {
  it('registers the five hooks, each running board-event.mjs on the config file', () => {
    const { claudeSettingsPath, config } = write();
    const text = readFileSync(claudeSettingsPath, 'utf8');
    const settings = JSON.parse(text) as { hooks: Record<string, unknown> };

    expect(Object.keys(settings.hooks).sort()).toEqual(['Notification', 'PostToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit']);
    for (const [name, groups] of Object.entries(settings.hooks)) {
      expect(JSON.stringify(groups), name).toContain(BOARD_EVENT_SCRIPT);
      expect(JSON.stringify(groups), name).toContain(config);
    }
    expect(text).not.toContain(TARGET.secret);
    expect(settings.hooks.Notification).toMatchObject([{ matcher: 'permission_prompt' }]);
  });

  it("claude settings allow coderay's tools", () => {
    const { claudeSettingsPath } = write();

    const settings = JSON.parse(readFileSync(claudeSettingsPath, 'utf8')) as { hooks: unknown; permissions: unknown };

    expect(settings.permissions).toEqual({ allow: ['mcp__coderay'] });
    expect(Object.keys(settings).sort()).toEqual(['hooks', 'permissions']);
  });

  it('keeps the url, the secret and the card in a private config file that codex is pointed at too', () => {
    const { codexNotify, config } = write();

    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(config, 'utf8'))).toMatchObject({ url: TARGET.url, secret: TARGET.secret, cardId: CARD });
    expect(JSON.parse(readFileSync(config, 'utf8'))).not.toHaveProperty('timeoutMs');
    expect(codexNotify).toContain(BOARD_NOTIFY_SCRIPT);
    expect(codexNotify.at(-1)).toBe(config);
    expect(JSON.stringify(codexNotify)).not.toContain(TARGET.secret);
  });
});
