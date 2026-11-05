import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectDir } from '../../src/home';
import { LaunchSettingsError, LaunchSettingsStore } from '../../src/board/launch-settings';
import { tempDir } from '../helpers';

function setup() {
  const home = tempDir('ide-launch-home-');
  const root = tempDir('ide-launch-root-');
  const open = () => new LaunchSettingsStore({ home, root });
  return { home, root, open, ideFile: join(home, 'launch.json'), projectFile: join(projectDir(home, root), 'launch.json') };
}

describe('LaunchSettingsStore', () => {
  it("defaults to the CLI's own settings", () => {
    const { open } = setup();
    expect(open().view()).toEqual({ ide: {}, project: {}, effective: { permission: 'cli', defaultAccounts: {} } });
  });

  it('the project overrides the IDE', () => {
    const { open } = setup();
    const claudeAccount = randomUUID();
    const codexAccount = randomUUID();
    open().save('ide', { permission: 'all', defaultAccounts: { claude: claudeAccount } });
    open().save('project', { permission: 'edits', defaultAccounts: { codex: codexAccount } });

    const view = open().view();
    expect(view.ide).toEqual({ permission: 'all', defaultAccounts: { claude: claudeAccount } });
    expect(view.project).toEqual({ permission: 'edits', defaultAccounts: { codex: codexAccount } });
    expect(view.effective).toEqual({ permission: 'edits', defaultAccounts: { claude: claudeAccount, codex: codexAccount } });
  });

  it('a project account choice replaces the IDE one for the same engine, even when it is null', () => {
    const { open } = setup();
    const [ideClaude, ideCodex, projectClaude] = [randomUUID(), randomUUID(), randomUUID()];
    open().save('ide', { defaultAccounts: { claude: ideClaude, codex: ideCodex } });
    open().save('project', { defaultAccounts: { claude: projectClaude, codex: null } });

    expect(open().view().effective).toEqual({ permission: 'cli', defaultAccounts: { claude: projectClaude, codex: null } });
  });

  it('reads a file it cannot use as empty', () => {
    const { open, ideFile, projectFile } = setup();
    mkdirSync(dirname(projectFile), { recursive: true });
    writeFileSync(ideFile, '{nope');
    writeFileSync(projectFile, '{"permission":"edits"}');
    expect(open().view()).toEqual({ ide: {}, project: { permission: 'edits' }, effective: { permission: 'edits', defaultAccounts: {} } });

    writeFileSync(projectFile, '{"permission":"yolo"}');
    expect(open().view()).toEqual({ ide: {}, project: {}, effective: { permission: 'cli', defaultAccounts: {} } });
  });

  it('refuses unknown values', () => {
    const { open, ideFile, projectFile } = setup();
    const good = { permission: 'all', defaultAccounts: { claude: randomUUID() } };
    const store = open();
    store.save('ide', good);
    const before = readFileSync(ideFile, 'utf8');

    const bad = [
      { permission: 'yolo' },
      { defaultAccounts: { gemini: randomUUID() } },
      { defaultAccounts: { claude: '../x' } },
      { theme: 'dark' },
      { defaultAccounts: null },
      null,
    ];
    for (const raw of bad) {
      expect(() => store.save('ide', raw)).toThrow(LaunchSettingsError);
      expect(() => store.save('project', raw)).toThrow(LaunchSettingsError);
    }

    expect(readFileSync(ideFile, 'utf8')).toBe(before);
    expect(existsSync(projectFile)).toBe(false);
    expect(open().view().ide).toEqual(good);
  });
});
