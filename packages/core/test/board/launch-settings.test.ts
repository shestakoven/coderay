import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectDir } from '../../src/home';
import { LaunchSettingsError, LaunchSettingsStore, parseLaunchSettings } from '../../src/board/launch-settings';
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
    expect(open().view()).toEqual({ ide: {}, project: {}, effective: { permission: 'cli', defaultAccounts: {}, hiddenEngines: [] } });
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
    expect(view.effective).toEqual({ permission: 'edits', defaultAccounts: { claude: claudeAccount, codex: codexAccount }, hiddenEngines: [] });
  });

  it('a project account choice replaces the IDE one for the same engine, even when it is null', () => {
    const { open } = setup();
    const [ideClaude, ideCodex, projectClaude] = [randomUUID(), randomUUID(), randomUUID()];
    open().save('ide', { defaultAccounts: { claude: ideClaude, codex: ideCodex } });
    open().save('project', { defaultAccounts: { claude: projectClaude, codex: null } });

    expect(open().view().effective).toEqual({ permission: 'cli', defaultAccounts: { claude: projectClaude, codex: null }, hiddenEngines: [] });
  });

  it('reads a file it cannot use as empty', () => {
    const { open, ideFile, projectFile } = setup();
    mkdirSync(dirname(projectFile), { recursive: true });
    writeFileSync(ideFile, '{nope');
    writeFileSync(projectFile, '{"permission":"edits"}');
    expect(open().view()).toEqual({ ide: {}, project: { permission: 'edits' }, effective: { permission: 'edits', defaultAccounts: {}, hiddenEngines: [] } });

    writeFileSync(projectFile, '{"permission":"yolo"}');
    expect(open().view()).toEqual({ ide: {}, project: {}, effective: { permission: 'cli', defaultAccounts: {}, hiddenEngines: [] } });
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

  it('hiddenEngines is saved, read back and merged into effective', () => {
    const { open, ideFile } = setup();
    const claudeAccount = randomUUID();
    open().save('ide', { permission: 'all', hiddenEngines: ['opencode', 'codex'] });
    open().save('project', { defaultAccounts: { claude: claudeAccount } });

    expect(JSON.parse(readFileSync(ideFile, 'utf8'))).toEqual({ permission: 'all', hiddenEngines: ['opencode', 'codex'] });
    expect(open().view()).toEqual({
      ide: { permission: 'all', hiddenEngines: ['opencode', 'codex'] },
      project: { defaultAccounts: { claude: claudeAccount } },
      effective: { permission: 'all', defaultAccounts: { claude: claudeAccount }, hiddenEngines: ['opencode', 'codex'] },
    });
  });

  it('hiddenEngines drops duplicates and rejects an unknown engine or a non-array', () => {
    const { open, ideFile, projectFile } = setup();
    const store = open();

    expect(parseLaunchSettings({ hiddenEngines: ['opencode', 'codex', 'opencode', 'codex'] })).toEqual({ hiddenEngines: ['opencode', 'codex'] });
    expect(parseLaunchSettings({ hiddenEngines: [] })).toEqual({ hiddenEngines: [] });
    expect(parseLaunchSettings({ hiddenEngines: 'codex' })).toBe('"hiddenEngines" must be an array of engine ids');
    expect(parseLaunchSettings({ hiddenEngines: { codex: true } })).toBe('"hiddenEngines" must be an array of engine ids');
    expect(parseLaunchSettings({ hiddenEngines: ['codex', 'gemini'] })).toBe('"hiddenEngines" has an unknown engine "gemini"');
    // A terminal is not an agent: it cannot be hidden.
    expect(parseLaunchSettings({ hiddenEngines: ['shell'] })).toBe('"hiddenEngines" has an unknown engine "shell"');

    store.save('ide', { hiddenEngines: ['codex', 'claude', 'codex'] });
    expect(open().view().ide).toEqual({ hiddenEngines: ['codex', 'claude'] });
    const before = readFileSync(ideFile, 'utf8');
    for (const raw of [{ hiddenEngines: 'codex' }, { hiddenEngines: ['gemini'] }]) {
      expect(() => store.save('ide', raw)).toThrow(LaunchSettingsError);
      expect(() => store.save('project', raw)).toThrow(LaunchSettingsError);
    }
    expect(readFileSync(ideFile, 'utf8')).toBe(before);
    expect(existsSync(projectFile)).toBe(false);
  });

  it("a project's hiddenEngines wins over the CodeRay one in effective", () => {
    const { open } = setup();
    const effectiveHidden = () => open().view().effective.hiddenEngines;
    open().save('ide', { hiddenEngines: ['opencode'] });

    // The project has no list: the CodeRay one applies.
    open().save('project', { permission: 'edits' });
    expect(effectiveHidden()).toEqual(['opencode']);

    // The project's list replaces it, not merges with it.
    open().save('project', { permission: 'edits', hiddenEngines: ['codex'] });
    expect(effectiveHidden()).toEqual(['codex']);

    // An empty project list is still the project's choice: every agent shows.
    open().save('project', { hiddenEngines: [] });
    expect(effectiveHidden()).toEqual([]);
  });
});
