import { lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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
});
