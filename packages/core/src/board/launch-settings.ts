import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEngineId } from '@ide/protocol';
import type { EngineId, LaunchSettings, LaunchSettingsView, PermissionChoice } from '@ide/protocol';
import { isAccountId } from '../accounts/account-store';
import { projectDir } from '../home';
import { isRecord, parseJson } from '../json';
import { writeFileNoFollow } from '../mcp/config';

export class LaunchSettingsError extends Error {}

const PERMISSIONS: readonly unknown[] = ['cli', 'edits', 'all'];
const PRIVATE_FILE_MODE = 0o600;

type DefaultAccounts = Partial<Record<EngineId, string | null>>;

function parseAccounts(value: unknown): DefaultAccounts | string {
  if (!isRecord(value)) return '"defaultAccounts" must be an object';
  const accounts: DefaultAccounts = {};
  for (const [engine, id] of Object.entries(value)) {
    if (!isEngineId(engine)) return `"defaultAccounts" has an unknown engine "${engine}"`;
    if (id !== null && !isAccountId(id)) return `"defaultAccounts.${engine}" must be an account id or null`;
    accounts[engine] = id;
  }
  return accounts;
}

function parseHidden(value: unknown): EngineId[] | string {
  if (!Array.isArray(value)) return '"hiddenEngines" must be an array of engine ids';
  const hidden: EngineId[] = [];
  for (const engine of value) {
    if (!isEngineId(engine)) return `"hiddenEngines" has an unknown engine "${String(engine)}"`;
    if (!hidden.includes(engine)) hidden.push(engine);
  }
  return hidden;
}

export function parseLaunchSettings(raw: unknown): LaunchSettings | string {
  if (!isRecord(raw)) return 'the launch settings must be a JSON object';
  const settings: LaunchSettings = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'permission') {
      if (!PERMISSIONS.includes(value)) return '"permission" must be "cli", "edits" or "all"';
      settings.permission = value as PermissionChoice;
    } else if (key === 'defaultAccounts') {
      const accounts = parseAccounts(value);
      if (typeof accounts === 'string') return accounts;
      settings.defaultAccounts = accounts;
    } else if (key === 'hiddenEngines') {
      const hidden = parseHidden(value);
      if (typeof hidden === 'string') return hidden;
      settings.hiddenEngines = hidden;
    } else {
      return `unknown launch setting "${key}"`;
    }
  }
  return settings;
}

export class LaunchSettingsStore {
  private readonly idePath: string;
  private readonly projectPath: string;

  constructor(options: { home: string; root: string }) {
    this.idePath = join(options.home, 'launch.json');
    this.projectPath = join(projectDir(options.home, options.root), 'launch.json');
  }

  view(): LaunchSettingsView {
    const ide = this.read(this.idePath);
    const project = this.read(this.projectPath);
    return {
      ide,
      project,
      effective: {
        permission: project.permission ?? ide.permission ?? 'cli',
        defaultAccounts: { ...ide.defaultAccounts, ...project.defaultAccounts },
        hiddenEngines: project.hiddenEngines ?? ide.hiddenEngines ?? [],
      },
    };
  }

  save(level: 'ide' | 'project', raw: unknown): void {
    const settings = parseLaunchSettings(raw);
    if (typeof settings === 'string') throw new LaunchSettingsError(settings);
    writeFileNoFollow(level === 'ide' ? this.idePath : this.projectPath, `${JSON.stringify(settings, null, 2)}\n`, PRIVATE_FILE_MODE);
  }

  private read(path: string): LaunchSettings {
    try {
      const settings = parseLaunchSettings(parseJson(readFileSync(path, 'utf8')));
      return typeof settings === 'string' ? {} : settings;
    } catch {
      return {};
    }
  }
}
