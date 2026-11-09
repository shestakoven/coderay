import { useEffect, useId, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import type { CardEngine, EngineAccountsView, EngineId, EngineStatus, LaunchSettingsView, ModelInfo } from '@ide/protocol';
import { ENGINE_NAMES } from './board-model';
import './board.css';

export interface SessionPick {
  engine: CardEngine;
  accountId: string | null;
  model: string | null;
  /** Present and true when the owner asked to make this account the project's default for the engine. */
  makeDefault?: boolean;
}

export interface LastPick {
  engine: CardEngine;
  model: string | null;
}

export interface NewSessionDialogProps {
  /** The column the session starts in; the parent sends it with the pick. */
  columnId: string;
  engines: EngineStatus[];
  accounts: EngineAccountsView[];
  /** Every engine's models; the dialog lists the picked engine's. */
  models: ModelInfo[];
  launch: LaunchSettingsView;
  last: LastPick | null;
  /** The project's root: the last model of each engine is remembered per project. */
  projectRoot?: string;
  onStart: (pick: SessionPick) => void;
  onCancel: () => void;
}

const AGENT_ENGINES: readonly EngineId[] = ['claude', 'codex', 'opencode'];
const CARD_ENGINES = Object.keys(ENGINE_NAMES);
const LAST_PICK_KEY = 'ide.board.lastPick.';
const lastModelKey = (root: string, engine: CardEngine): string => `coderay.lastModel.${root}.${engine}`;

// A blocked store only means the model is forgotten.
function rememberedModel(root: string, engine: CardEngine): string | null {
  try {
    return localStorage.getItem(lastModelKey(root, engine));
  } catch {
    return null;
  }
}

function rememberModel(root: string, engine: CardEngine, model: string | null): void {
  try {
    if (model === null) localStorage.removeItem(lastModelKey(root, engine));
    else localStorage.setItem(lastModelKey(root, engine), model);
  } catch {
    // see rememberedModel
  }
}

/** The engine and model the project's last new session ran with. */
export function loadLastPick(storage: Storage | undefined, project: string): LastPick | null {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(LAST_PICK_KEY + project) ?? 'null');
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { engine, model } = parsed as Record<string, unknown>;
    if (typeof engine !== 'string' || !CARD_ENGINES.includes(engine)) return null;
    return { engine: engine as CardEngine, model: typeof model === 'string' ? model : null };
  } catch {
    return null;
  }
}

export function saveLastPick(storage: Storage | undefined, project: string, pick: LastPick): void {
  try {
    storage?.setItem(LAST_PICK_KEY + project, JSON.stringify({ engine: pick.engine, model: pick.model }));
  } catch {
    // a blocked store only means the pick is forgotten
  }
}

/** The account a new session of `engine` starts under: the project's default for it (null is System), else the engine's active account, else System. */
function prefillAccount(engine: CardEngine, launch: LaunchSettingsView, accounts: EngineAccountsView[]): string | null {
  if (engine === 'shell') return null;
  const known = accounts.find((entry) => entry.engine === engine)?.accounts ?? [];
  const exists = (id: string | null | undefined): id is string => typeof id === 'string' && known.some((account) => account.id === id);
  const preset = launch.effective.defaultAccounts[engine];
  if (preset === null) return null;
  // A default that names a removed account falls back as if none were set.
  if (exists(preset)) return preset;
  const active = accounts.find((entry) => entry.engine === engine)?.activeId;
  return exists(active) ? active : null;
}

/** What the owner changed in the dialog; an absent account or model means the prefilled one. */
interface Choice {
  engine: CardEngine;
  account?: string | null;
  /** The model picked for each engine in this dialog; going to another engine and back keeps it. */
  models: Partial<Record<CardEngine, string | null>>;
  /** Ticked "use for new sessions in this project"; going to another engine or account clears it. */
  makeDefault?: boolean;
}

const FOCUSABLE = 'button:not(:disabled), select:not(:disabled), input:not(:disabled)';

export function NewSessionDialog({ engines, accounts, models, launch, last, projectRoot = '', onStart, onCancel }: NewSessionDialogProps) {
  const titleId = useId();
  const root = useRef<HTMLDivElement>(null);
  const checkedRadio = useRef<HTMLButtonElement>(null);
  // Read while the first render runs, before the dialog's own focus moves it.
  const opener = useRef(document.activeElement as HTMLElement | null);
  const [focusToken, setFocusToken] = useState(0);

  const hidden = launch.effective.hiddenEngines;
  const listed: CardEngine[] = [...AGENT_ENGINES.filter((engine) => !hidden.includes(engine) && engines.some((status) => status.engine === engine)), 'shell'];
  const statusOf = (engine: CardEngine) => engines.find((status) => status.engine === engine);
  const ready = (engine: CardEngine) => engine === 'shell' || statusOf(engine)?.state === 'ready';

  const [choice, setChoice] = useState<Choice>(() => ({
    engine: last && listed.includes(last.engine) && ready(last.engine) ? last.engine : listed.find(ready) ?? 'shell',
    models: {},
  }));
  const { engine } = choice;
  const isShell = engine === 'shell';
  const accountId = isShell ? null : choice.account !== undefined ? choice.account : prefillAccount(engine, launch, accounts);
  const picked = choice.models[engine];
  const model = isShell ? null : picked !== undefined ? picked : (rememberedModel(projectRoot, engine) ?? (last?.engine === engine ? last.model : null));
  const canStart = ready(engine);
  const offerDefault = !isShell && accountId !== prefillAccount(engine, launch, accounts);

  const engineAccounts = accounts.find((entry) => entry.engine === engine)?.accounts ?? [];
  const engineModels = models.filter((entry) => entry.engine === engine);
  // A remembered model the list no longer carries still shows, so the select names what will be sent.
  if (model !== null && !engineModels.some((entry) => entry.value === model)) engineModels.push({ value: model, name: model, engine: engine as EngineId, efforts: [] });

  useEffect(() => {
    checkedRadio.current?.focus();
  }, [focusToken]);

  useEffect(() => {
    const back = opener.current;
    return () => back?.focus?.();
  }, []);

  const pick = (next: CardEngine) => {
    if (!ready(next) || next === engine) return;
    setChoice((current) => ({ engine: next, models: current.models }));
  };

  const start = () => {
    if (!canStart) return;
    if (!isShell) rememberModel(projectRoot, engine, model);
    onStart({ engine, accountId, model, ...(offerDefault && choice.makeDefault ? { makeDefault: true } : {}) });
  };

  const onAccount = (event: ChangeEvent<HTMLSelectElement>) => {
    const value = event.currentTarget.value;
    setChoice((current) => ({ ...current, account: value === '' ? null : value, makeDefault: false }));
  };

  const onMakeDefault = () => setChoice((current) => ({ ...current, makeDefault: !current.makeDefault }));

  const onModel = (event: ChangeEvent<HTMLSelectElement>) => {
    const value = event.currentTarget.value;
    setChoice((current) => ({ ...current, models: { ...current.models, [engine]: value === '' ? null : value } }));
  };

  const onArrow = (event: KeyboardEvent<HTMLDivElement>) => {
    const enabled = listed.filter(ready);
    const at = enabled.indexOf(engine);
    const step = (offset: number) => enabled[(at + offset + enabled.length) % enabled.length];
    const next = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? step(1)
      : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? step(-1)
        : event.key === 'Home' ? enabled[0]
          : event.key === 'End' ? enabled[enabled.length - 1]
            : undefined;
    if (next === undefined) return;
    event.preventDefault();
    pick(next);
    setFocusToken((token) => token + 1);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const target = event.target as HTMLElement;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    } else if (event.key === 'Enter') {
      // Enter on Cancel or Start is that button's own click.
      if (target.tagName === 'BUTTON' && target.getAttribute('role') !== 'radio') return;
      event.preventDefault();
      start();
    } else if (event.key === 'Tab') {
      const items = [...(root.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((item) => item.tabIndex >= 0);
      const first = items[0];
      const lastItem = items[items.length - 1];
      if (!first || !lastItem) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        lastItem.focus();
      } else if (!event.shiftKey && document.activeElement === lastItem) {
        event.preventDefault();
        first.focus();
      }
    }
  };

  return (
    <>
      <div className="bdialog-scrim" onMouseDown={onCancel} />
      <div ref={root} className="bdialog" role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={onKeyDown}>
        <h2 id={titleId} className="bdialog-title">New session</h2>

        <div className="bdialog-section">
          <span className="bdialog-label" aria-hidden="true">Engine</span>
          <div className="bengines" role="radiogroup" aria-label="Engine" onKeyDown={onArrow}>
            {listed.map((id) => {
              const checked = id === engine;
              const hint = ready(id) ? null : statusOf(id)?.hint ?? null;
              return (
                <button
                  key={id}
                  ref={checked ? checkedRadio : undefined}
                  type="button"
                  role="radio"
                  className="bengine"
                  aria-checked={checked}
                  disabled={!ready(id)}
                  title={hint ?? undefined}
                  tabIndex={checked ? 0 : -1}
                  onClick={() => pick(id)}
                >
                  <span className="bengine-mark" aria-hidden="true" />
                  <span className="bengine-name">{ENGINE_NAMES[id]}</span>
                  {hint && <span className="bengine-hint">{hint}</span>}
                </button>
              );
            })}
          </div>
        </div>

        {!isShell && (
          <div className="bdialog-fields">
            <label className="bfield">
              <span className="bdialog-label">Account</span>
              <select aria-label="Account" value={accountId ?? ''} onChange={onAccount}>
                <option value="">System</option>
                {engineAccounts.map((account) => (
                  <option key={account.id} value={account.id}>{account.plan ? `${account.email} · ${account.plan}` : account.email}</option>
                ))}
              </select>
            </label>
            {offerDefault && (
              <label className="cr-check bdialog-check">
                <input type="checkbox" checked={choice.makeDefault === true} onChange={onMakeDefault} />
                <span>Use for new {ENGINE_NAMES[engine]} sessions in this project</span>
              </label>
            )}
            <label className="bfield">
              <span className="bdialog-label">Model</span>
              <select aria-label="Model" value={model ?? ''} onChange={onModel}>
                <option value="">Default</option>
                {engineModels.map((entry) => (
                  <option key={entry.value} value={entry.value}>{entry.name}</option>
                ))}
              </select>
            </label>
          </div>
        )}

        <div className="bdialog-foot">
          <span className="bdialog-keys" aria-hidden="true">
            <kbd>↵</kbd> start <kbd>esc</kbd> cancel
          </span>
          <button type="button" className="bdbtn" onClick={onCancel}>Cancel</button>
          <button type="button" className="bdbtn primary" onClick={start} disabled={!canStart}>Start</button>
        </div>
      </div>
    </>
  );
}
