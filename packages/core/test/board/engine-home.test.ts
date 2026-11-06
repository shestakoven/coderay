import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { accountHome, SYSTEM_HOME } from '../../src/accounts/account-homes';
import { engineHome } from '../../src/board/engine-home';

describe('engineHome', () => {
  it("falls back to the owner's home for the System account", () => {
    const owner = { CLAUDE_CONFIG_DIR: '/owner/claude', CODEX_HOME: '/owner/codex', XDG_DATA_HOME: '/owner/share' };
    expect([engineHome('claude', SYSTEM_HOME, owner), engineHome('codex', SYSTEM_HOME, owner), engineHome('opencode', SYSTEM_HOME, owner)]).toEqual([
      '/owner/claude', '/owner/codex', '/owner/share/opencode',
    ]);
    expect([engineHome('claude', SYSTEM_HOME, {}), engineHome('codex', SYSTEM_HOME, {}), engineHome('opencode', SYSTEM_HOME, {})]).toEqual([
      join(homedir(), '.claude'), join(homedir(), '.codex'), join(homedir(), '.local', 'share', 'opencode'),
    ]);
  });

  it("is the signed account's own home whatever the owner's environment says", () => {
    const owner = { CLAUDE_CONFIG_DIR: '/owner/claude', CODEX_HOME: '/owner/codex', XDG_DATA_HOME: '/owner/share' };
    expect([
      engineHome('claude', accountHome('claude', '/accounts/c1'), owner),
      engineHome('codex', accountHome('codex', '/accounts/x1'), owner),
      engineHome('opencode', accountHome('opencode', '/accounts/o1'), owner),
    ]).toEqual(['/accounts/c1', '/accounts/x1', '/accounts/o1/data/opencode']);
  });
});
