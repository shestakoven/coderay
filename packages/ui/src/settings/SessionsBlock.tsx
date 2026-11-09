import { useEffect, useRef, useState } from 'react';
import {
  CODEX_EDITS_NOTE, ENGINE_NAMES, type AccountView, type BoardClientMessage, type EngineAccountsView, type EngineId, type LaunchSettings, type LaunchSettingsView, type PermissionChoice,
} from '@ide/protocol';
import { BLOCKS } from './categories';
import { Setting } from './controls';

type Level = 'ide' | 'project';

/** A save sent at one level; it holds while `launch` is still the view it was sent against. */
interface Sent {
  requestId: string;
  settings: LaunchSettings;
  base: LaunchSettingsView;
  /** The control it changed: the permission mode, the shown agents, or an engine's account. */
  field: string;
  // The send failed (no connection), or the core did not answer in time.
  unsent: boolean;
  expired: boolean;
}

/** A save that has not answered frees its level again after this long. */
const SAVE_WAIT_MS = 15_000;
/** "Saved" stays next to the control the core answered for this long. */
const SAVED_MS = 2_000;
const LEVEL_NAMES: Record<Level, string> = { ide: 'the CodeRay setting', project: "this project's setting" };

/** The permission choices in the Settings wording, which the session header uses too. */
export const PERMISSIONS: { value: PermissionChoice; label: string }[] = [
  { value: 'cli', label: "Use the CLI's own settings" },
  { value: 'edits', label: 'Allow edits, ask before commands' },
  { value: 'all', label: 'Allow everything' },
];
const SAME = 'same';
const AGENTS = 'agents';

// Account ids carry the prefix, so no id can be mistaken for a choice.
const ACTIVE = 'active';
const SYSTEM = 'system';
const ID = 'id:';

const isPermission = (value: string): value is PermissionChoice => PERMISSIONS.some((option) => option.value === value);

const accountChoice = (project: LaunchSettings, engine: EngineId): string => {
  const id = project.defaultAccounts?.[engine];
  return id === undefined ? ACTIVE : id === null ? SYSTEM : ID + id;
};

const permissionText = (value: PermissionChoice): string => PERMISSIONS.find((option) => option.value === value)?.label ?? value;

const accountText = (account: AccountView): string => (account.plan ? `${account.email} · ${account.plan}` : account.email);

const activeText = (entry: EngineAccountsView): string => entry.accounts.find((account) => account.id === entry.activeId)?.email ?? 'System';

// A project without its own default takes CodeRay's when there is one, as the core merges them.
const inheritText = (entry: EngineAccountsView, ide: LaunchSettings): string => {
  const id = ide.defaultAccounts?.[entry.engine];
  if (id === undefined) return "Engine's active account";
  const account = id === null ? null : entry.accounts.find((candidate) => candidate.id === id);
  return `Same as CodeRay (${id === null ? 'System' : account ? account.email : 'removed account'})`;
};

export function SessionsBlock({ launch, accounts, send, error }: {
  launch: LaunchSettingsView;
  accounts: EngineAccountsView[];
  /** Returns false when the message could not be sent. */
  send: (message: BoardClientMessage) => boolean | void;
  /** The latest board.error; one that answers a save here shows next to the block. */
  error?: { requestId: string | null; message: string } | null;
}) {
  const block = BLOCKS.find((candidate) => candidate.id === 'sessions')!;
  const [sent, setSent] = useState<Partial<Record<Level, Sent>>>({});
  // The controls the core has just answered for, each shown with "Saved" for a moment.
  const [saved, setSaved] = useState<Record<string, true>>({});
  const savedTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => savedTimers.current.forEach((timer) => clearTimeout(timer)), []);
  // A new launch view answers the saves sent before it.
  const live = (level: Level): Sent | null => {
    const entry = sent[level];
    return entry && entry.base === launch ? entry : null;
  };
  const failure = (level: Level): string | null => {
    const entry = live(level);
    if (!entry) return null;
    if (entry.unsent) return `Not connected to the CodeRay core, so ${LEVEL_NAMES[level]} was not saved. Try again when it reconnects.`;
    if (error && error.requestId === entry.requestId) return `Could not save ${LEVEL_NAMES[level]}: ${error.message}`;
    if (entry.expired) return `The CodeRay core did not answer, so ${LEVEL_NAMES[level]} may not be saved.`;
    return null;
  };
  const waiting = (level: Level): boolean => live(level) !== null && failure(level) === null;
  // What the level holds now: the save still on its way (or unanswered), else the core's.
  const current = (level: Level): LaunchSettings => {
    const entry = live(level);
    return entry && !entry.unsent && !(error && error.requestId === entry.requestId) ? entry.settings : launch[level];
  };

  const pendingIds = (['ide', 'project'] as const).map((level) => (waiting(level) ? sent[level]!.requestId : '')).join(' ');
  useEffect(() => {
    if (pendingIds.trim() === '') return;
    const timer = setTimeout(() => {
      setSent((entries) => Object.fromEntries(Object.entries(entries).map(([level, entry]) => [level, pendingIds.includes(entry.requestId) ? { ...entry, expired: true } : entry])));
    }, SAVE_WAIT_MS);
    return () => clearTimeout(timer);
  }, [pendingIds]);

  // A new launch view is the core's answer to the saves sent before it.
  useEffect(() => {
    const answered = (['ide', 'project'] as const).flatMap((level) => {
      const entry = sent[level];
      return entry && entry.base !== launch && !entry.unsent ? [{ level, key: `${level}:${entry.field}` }] : [];
    });
    if (answered.length === 0) return;
    const levels = new Set<string>(answered.map((item) => item.level));
    setSent((entries) => Object.fromEntries(Object.entries(entries).filter(([level]) => !levels.has(level))));
    const keys = answered.map((item) => item.key);
    setSaved((current) => ({ ...current, ...Object.fromEntries(keys.map((key) => [key, true as const])) }));
    savedTimers.current.push(setTimeout(() => setSaved((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !keys.includes(key)))), SAVED_MS));
  }, [launch, sent]);

  // The core replaces the whole level, so every save carries the keys it does not change.
  const save = (level: Level, field: string, settings: LaunchSettings): void => {
    const requestId = crypto.randomUUID();
    const delivered = send({ type: 'launch.settings.save', requestId, level, settings }) !== false;
    setSent((entries) => ({ ...entries, [level]: { requestId, settings, base: launch, field, unsent: !delivered, expired: false } }));
  };
  const isSaved = (level: Level, field: string): boolean => saved[`${level}:${field}`] === true;

  const choosePermission = (level: Level, value: string): void => {
    const next: LaunchSettings = { ...current(level) };
    if (value === SAME) delete next.permission;
    else if (isPermission(value)) next.permission = value;
    else return;
    save(level, 'permission', next);
  };

  const chooseAccount = (engine: EngineId, value: string): void => {
    const project = current('project');
    const defaults = { ...project.defaultAccounts };
    if (value === ACTIVE) delete defaults[engine];
    else defaults[engine] = value === SYSTEM ? null : value.slice(ID.length);
    save('project', engine, { ...project, defaultAccounts: defaults });
  };

  const ide = current('ide');
  const project = current('project');
  const hidden = ide.hiddenEngines ?? [];
  const offered = accounts.filter((entry) => !hidden.includes(entry.engine));

  // A change while the last one is still on its way is dropped, so the focus stays on the box.
  const toggleAgent = (engine: EngineId): void => {
    if (waiting('ide')) return;
    save('ide', AGENTS, { ...ide, hiddenEngines: hidden.includes(engine) ? hidden.filter((id) => id !== engine) : [...hidden, engine] });
  };
  const errors = (['ide', 'project'] as const).flatMap((level) => {
    const text = failure(level);
    return text === null ? [] : [{ level, text }];
  });

  return (
    <Setting id="sessions" title={block.title} help={block.help}>
      <div className="ss">
        {accounts.length > 0 && (
          <div className="ss-group" aria-busy={waiting('ide')}>
            <span className="ss-head">
              <h4 className="ss-title">Agents to show</h4>
              <span className="sw-field-help">All projects</span>
              {isSaved('ide', AGENTS) && <span className="ss-saved" role="status">Saved</span>}
            </span>
            <div className="ss-agents" role="group" aria-label="Agents to show">
              {accounts.map((entry) => (
                <label key={entry.engine} className="cr-check">
                  <input type="checkbox" checked={!hidden.includes(entry.engine)} onChange={() => toggleAgent(entry.engine)} />
                  <span>{ENGINE_NAMES[entry.engine]}</span>
                </label>
              ))}
            </div>
            <p className="sw-field-help">Hidden agents leave the new-session list and the account pickers. Sessions already on the board stay.</p>
            {offered.length === 0 && <p className="sw-field-help">Every agent is hidden, so New session offers Terminal only.</p>}
          </div>
        )}
        <div className="ss-group">
          <h4 className="ss-title">Permission mode</h4>
          <div className="ss-pick">
            <label className="sw-field">
              <span className="ss-head">
                <span className="sw-field-label">CodeRay</span>
                {isSaved('ide', 'permission') && <span className="ss-saved" role="status">Saved</span>}
              </span>
              <select aria-label="CodeRay permission mode" value={ide.permission ?? 'cli'} disabled={waiting('ide')} aria-busy={waiting('ide')} onChange={(event) => choosePermission('ide', event.target.value)}>
                {PERMISSIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
              <span className="sw-field-help ss-line">&nbsp;</span>
            </label>
            <label className="sw-field">
              <span className="ss-head">
                <span className="sw-field-label">This project</span>
                {isSaved('project', 'permission') && <span className="ss-saved" role="status">Saved</span>}
              </span>
              <select aria-label="Project permission mode" value={project.permission ?? SAME} disabled={waiting('project')} aria-busy={waiting('project')} onChange={(event) => choosePermission('project', event.target.value)}>
                <option value={SAME}>Same as CodeRay</option>
                {PERMISSIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
              <span className="sw-field-help ss-line">{project.permission === undefined ? `Now: ${permissionText(ide.permission ?? 'cli')}` : 'Overrides the CodeRay setting'}</span>
            </label>
          </div>
          {(ide.permission === 'edits' || project.permission === 'edits') && <p className="sw-field-help">{CODEX_EDITS_NOTE}</p>}
          <p className="sw-field-help">Running sessions keep the mode they started with.</p>
        </div>
        {offered.length > 0 && (
          <div className="ss-group">
            <h4 className="ss-title">Default account for this project</h4>
            <div className="ss-pick">
              {offered.map((entry) => {
                const choice = accountChoice(project, entry.engine);
                // A default that names a removed account still shows, so the select says what is saved.
                const removed = choice.startsWith(ID) && !entry.accounts.some((account) => ID + account.id === choice);
                return (
                  <label key={entry.engine} className="sw-field">
                    <span className="ss-head">
                      <span className="sw-field-label">{ENGINE_NAMES[entry.engine]}</span>
                      {isSaved('project', entry.engine) && <span className="ss-saved" role="status">Saved</span>}
                    </span>
                    <select aria-label={`${ENGINE_NAMES[entry.engine]} account for this project`} value={choice} disabled={waiting('project')} aria-busy={waiting('project')} onChange={(event) => chooseAccount(entry.engine, event.target.value)}>
                      <option value={ACTIVE}>{inheritText(entry, ide)}</option>
                      <option value={SYSTEM}>System</option>
                      {entry.accounts.map((account) => <option key={account.id} value={ID + account.id}>{accountText(account)}</option>)}
                      {removed && <option value={choice}>Removed account</option>}
                    </select>
                    <span className="sw-field-help ss-line">{choice === ACTIVE && ide.defaultAccounts?.[entry.engine] === undefined ? activeText(entry) : '\u00a0'}</span>
                  </label>
                );
              })}
            </div>
          </div>
        )}
        {errors.map((entry) => <p key={entry.level} className="sw-error ss-error" role="alert">{entry.text}</p>)}
      </div>
    </Setting>
  );
}
