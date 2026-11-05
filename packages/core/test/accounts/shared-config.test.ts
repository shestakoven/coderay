import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { linkSharedConfig } from '../../src/accounts/shared-config';
import { tempDir } from '../helpers';

function setup() {
  const userHome = tempDir('ide-shared-home-');
  const accountDir = tempDir('ide-shared-account-');
  return { userHome, accountDir };
}

function write(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const isLink = (path: string): boolean => stat(path)?.isSymbolicLink() ?? false;

// Every path under root with its type, modification time and content: any write inside changes it.
function snapshot(root: string): string[] {
  const lines = [`${root} ${lstatSync(root).mtimeMs}`];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const info = lstatSync(path);
      lines.push(`${path} ${info.isDirectory() ? 'dir' : 'file'} ${info.mtimeMs}${info.isFile() ? ` ${readFileSync(path, 'utf8')}` : ''}`);
      if (info.isDirectory()) walk(path);
    }
  };
  walk(root);
  return lines;
}

describe('linkSharedConfig', () => {
  it("links the owner's config into a new account home", () => {
    const { userHome, accountDir } = setup();
    const source = join(userHome, '.claude');
    write(join(source, 'settings.json'), '{"theme":"dark"}');
    write(join(source, 'skills', 'review', 'SKILL.md'), 'review');
    write(join(source, '.credentials.json'), 'secret');

    const report = linkSharedConfig('claude', accountDir, userHome);

    expect(report.linked.slice().sort()).toEqual(['settings.json', 'skills']);
    expect(report.kept).toEqual([]);
    for (const name of ['settings.json', 'skills']) {
      expect(isLink(join(accountDir, name))).toBe(true);
      expect(readlinkSync(join(accountDir, name))).toBe(join(source, name));
    }
    expect(readFileSync(join(accountDir, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}');
    expect(readFileSync(join(accountDir, 'skills', 'review', 'SKILL.md'), 'utf8')).toBe('review');
    expect(stat(join(accountDir, '.credentials.json'))).toBeUndefined();
    expect(readFileSync(join(source, '.credentials.json'), 'utf8')).toBe('secret');
  });

  it('keeps a real file in the account home', () => {
    const { userHome, accountDir } = setup();
    const source = join(userHome, '.claude');
    write(join(source, 'settings.json'), 'owner');
    write(join(source, 'skills', 'review', 'SKILL.md'), 'review');
    write(join(accountDir, 'settings.json'), 'mine');
    const elsewhere = join(userHome, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(accountDir, 'skills'));

    const report = linkSharedConfig('claude', accountDir, userHome);

    expect(report.kept.slice().sort()).toEqual(['settings.json', 'skills']);
    expect(report.linked).toEqual([]);
    expect(isLink(join(accountDir, 'settings.json'))).toBe(false);
    expect(readFileSync(join(accountDir, 'settings.json'), 'utf8')).toBe('mine');
    expect(readlinkSync(join(accountDir, 'skills'))).toBe(elsewhere);
    expect(readFileSync(join(source, 'settings.json'), 'utf8')).toBe('owner');
  });

  it('is idempotent', () => {
    const { userHome, accountDir } = setup();
    const source = join(userHome, '.claude');
    write(join(source, 'settings.json'), 'owner');
    write(join(source, 'CLAUDE.md'), 'rules');
    expect(linkSharedConfig('claude', accountDir, userHome).linked).toHaveLength(2);

    expect(linkSharedConfig('claude', accountDir, userHome)).toEqual({ linked: [], kept: [] });
    expect(readlinkSync(join(accountDir, 'settings.json'))).toBe(join(source, 'settings.json'));
    expect(readlinkSync(join(accountDir, 'CLAUDE.md'))).toBe(join(source, 'CLAUDE.md'));
  });

  it('skips what the owner does not have', () => {
    const { userHome, accountDir } = setup();
    write(join(userHome, '.codex', 'config.toml'), 'model = "x"');

    const report = linkSharedConfig('codex', accountDir, userHome);

    expect(report).toEqual({ linked: ['config.toml'], kept: [] });
    expect(isLink(join(accountDir, 'config.toml'))).toBe(true);
    expect(stat(join(accountDir, 'AGENTS.md'))).toBeUndefined();
    expect(stat(join(accountDir, 'prompts'))).toBeUndefined();
    expect(stat(join(accountDir, 'skills'))).toBeUndefined();
  });

  it("links opencode's whole config dir", () => {
    const { userHome, accountDir } = setup();
    const source = join(userHome, '.config', 'opencode');
    write(join(source, 'opencode.json'), '{"model":"x"}');
    write(join(source, 'agent', 'plan.md'), 'plan');

    const report = linkSharedConfig('opencode', accountDir, userHome);

    const link = join(accountDir, 'config', 'opencode');
    expect(report.linked).toHaveLength(1);
    expect(report.kept).toEqual([]);
    expect(isLink(link)).toBe(true);
    expect(readlinkSync(link)).toBe(source);
    expect(readFileSync(join(link, 'opencode.json'), 'utf8')).toBe('{"model":"x"}');
    expect(readFileSync(join(link, 'agent', 'plan.md'), 'utf8')).toBe('plan');
  });

  it('links exactly the listed entries and no logins or histories', () => {
    const { userHome, accountDir } = setup();
    const claude = ['settings.json', 'CLAUDE.md', 'skills', 'plugins', 'agents', 'commands', 'output-styles', 'hooks', 'keybindings.json'];
    const codex = ['config.toml', 'AGENTS.md', 'prompts', 'skills'];
    for (const [dir, listed, others] of [['.claude', claude, ['.credentials.json', 'history.jsonl', 'projects']], ['.codex', codex, ['auth.json', 'history.jsonl', 'sessions']]] as const) {
      for (const name of [...listed, ...others]) write(join(userHome, dir, name, 'entry'), name);
    }

    const claudeHome = join(accountDir, 'claude');
    const codexHome = join(accountDir, 'codex');
    expect(linkSharedConfig('claude', claudeHome, userHome).linked.slice().sort()).toEqual(claude.slice().sort());
    expect(linkSharedConfig('codex', codexHome, userHome).linked.slice().sort()).toEqual(codex.slice().sort());
    expect(readdirSync(claudeHome).sort()).toEqual(claude.slice().sort());
    expect(readdirSync(codexHome).sort()).toEqual(codex.slice().sort());
  });

  it('does nothing when the owner has no config', () => {
    const { userHome, accountDir } = setup();
    for (const engine of ['claude', 'codex', 'opencode'] as const) {
      expect(linkSharedConfig(engine, accountDir, userHome)).toEqual({ linked: [], kept: [] });
    }
    expect(readdirSync(accountDir)).toEqual([]);
    expect(readdirSync(userHome)).toEqual([]);
  });

  it('never writes inside the owner config', () => {
    const { userHome, accountDir } = setup();
    const opencodeDir = tempDir('ide-shared-opencode-');
    write(join(userHome, '.claude', 'settings.json'), 'owner');
    write(join(userHome, '.claude', 'CLAUDE.md'), 'rules');
    write(join(userHome, '.claude', 'skills', 'review', 'SKILL.md'), 'review');
    mkdirSync(join(userHome, '.claude', 'plugins'));
    write(join(userHome, '.config', 'opencode', 'opencode.json'), '{}');
    write(join(accountDir, 'CLAUDE.md'), 'mine');
    const elsewhere = join(userHome, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(accountDir, 'plugins'));
    const before = snapshot(userHome);

    linkSharedConfig('claude', accountDir, userHome);
    linkSharedConfig('claude', accountDir, userHome);
    linkSharedConfig('opencode', opencodeDir, userHome);
    linkSharedConfig('opencode', opencodeDir, userHome);

    expect(snapshot(userHome)).toEqual(before);
  });

  it("defaults the owner's home to the OS home", () => {
    const { userHome, accountDir } = setup();
    write(join(userHome, '.claude', 'settings.json'), 'owner');
    vi.stubEnv('HOME', userHome);
    onTestFinished(() => { vi.unstubAllEnvs(); });

    expect(linkSharedConfig('claude', accountDir)).toEqual({ linked: ['settings.json'], kept: [] });
    expect(readlinkSync(join(accountDir, 'settings.json'))).toBe(join(userHome, '.claude', 'settings.json'));
  });
});
