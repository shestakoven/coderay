import {
  ENGINE_NAMES, type AccountView, type BoardClientMessage, type EngineAccountsView, type EngineId, type LaunchSettings, type LaunchSettingsView, type PermissionChoice,
} from '@ide/protocol';
import { BLOCKS } from './categories';
import { Setting } from './controls';

type Level = 'ide' | 'project';

const PERMISSIONS: { value: PermissionChoice; label: string }[] = [
  { value: 'cli', label: "Use the CLI's own settings" },
  { value: 'edits', label: 'Allow edits, ask before commands' },
  { value: 'all', label: 'Allow everything' },
];
const SAME = 'same';

// Account ids carry the prefix, so no id can be mistaken for a choice.
const ACTIVE = 'active';
const SYSTEM = 'system';
const ID = 'id:';

const isPermission = (value: string): value is PermissionChoice => PERMISSIONS.some((option) => option.value === value);

const accountChoice = (project: LaunchSettings, engine: EngineId): string => {
  const id = project.defaultAccounts?.[engine];
  return id === undefined ? ACTIVE : id === null ? SYSTEM : ID + id;
};

const accountText = (account: AccountView): string => (account.plan ? `${account.email} · ${account.plan}` : account.email);

const activeText = (entry: EngineAccountsView): string => {
  const active = entry.accounts.find((account) => account.id === entry.activeId);
  return `Engine's active account (${active ? active.email : 'System'})`;
};

export function SessionsBlock({ launch, accounts, send }: {
  launch: LaunchSettingsView;
  accounts: EngineAccountsView[];
  send: (message: BoardClientMessage) => void;
}) {
  const block = BLOCKS.find((candidate) => candidate.id === 'sessions')!;

  // The core replaces the whole level, so every save carries the keys it does not change.
  const save = (level: Level, settings: LaunchSettings): void => send({ type: 'launch.settings.save', requestId: crypto.randomUUID(), level, settings });

  const choosePermission = (level: Level, value: string): void => {
    const next: LaunchSettings = { ...launch[level] };
    if (value === SAME) delete next.permission;
    else if (isPermission(value)) next.permission = value;
    else return;
    save(level, next);
  };

  const chooseAccount = (engine: EngineId, value: string): void => {
    const defaults = { ...launch.project.defaultAccounts };
    if (value === ACTIVE) delete defaults[engine];
    else defaults[engine] = value === SYSTEM ? null : value.slice(ID.length);
    save('project', { ...launch.project, defaultAccounts: defaults });
  };

  return (
    <Setting id="sessions" title={block.title} help={block.help}>
      <div className="ss">
        <div className="ss-group">
          <h4 className="ss-title">Permission mode</h4>
          <div className="ss-pick">
            <label className="sw-field">
              <span className="sw-field-label">CodeRay</span>
              <select aria-label="CodeRay permission mode" value={launch.ide.permission ?? 'cli'} onChange={(event) => choosePermission('ide', event.target.value)}>
                {PERMISSIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <label className="sw-field">
              <span className="sw-field-label">This project</span>
              <select aria-label="Project permission mode" value={launch.project.permission ?? SAME} onChange={(event) => choosePermission('project', event.target.value)}>
                <option value={SAME}>Same as CodeRay</option>
                {PERMISSIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
          </div>
          <p className="sw-field-help">Running sessions keep the mode they started with.</p>
        </div>
        {accounts.length > 0 && (
          <div className="ss-group">
            <h4 className="ss-title">Default account for this project</h4>
            <div className="ss-pick">
              {accounts.map((entry) => {
                const choice = accountChoice(launch.project, entry.engine);
                // A default that names a removed account still shows, so the select says what is saved.
                const removed = choice.startsWith(ID) && !entry.accounts.some((account) => ID + account.id === choice);
                return (
                  <label key={entry.engine} className="sw-field">
                    <span className="sw-field-label">{ENGINE_NAMES[entry.engine]}</span>
                    <select aria-label={`${ENGINE_NAMES[entry.engine]} account for this project`} value={choice} onChange={(event) => chooseAccount(entry.engine, event.target.value)}>
                      <option value={ACTIVE}>{activeText(entry)}</option>
                      <option value={SYSTEM}>System</option>
                      {entry.accounts.map((account) => <option key={account.id} value={ID + account.id}>{accountText(account)}</option>)}
                      {removed && <option value={choice}>Removed account</option>}
                    </select>
                  </label>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </Setting>
  );
}
