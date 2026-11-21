import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactElement } from 'react';
import { MAX_CARD_TITLE, type BoardClientMessage, type BoardView, type CardView, type EngineAccountsView, type HubProject, type ModelInfo } from '@ide/protocol';
import { AccountMenu, canSwitch, switchQuestion, type AccountChoice } from '../board/AccountMenu';
import { contextPercent, deleteQuestion, ENGINE_NAMES, metaParts, shownContext, statusChip, SWITCH_SIZE } from '../board/board-model';
import { CardMenu, type MenuClose } from '../board/CardMenu';
import { NameInput, type Via } from '../board/ColumnHeader';
import { ConfirmDialog } from '../board/ConfirmDialog';
import { tagName } from '../board/TagSwatches';
import { levelOf } from '../chat/usage';
import type { ConnectionStatus } from '../net/socket';
import { isMac } from '../project/shortcuts';
import { VIEW_LABELS, type ProjectViewMode } from './project-views';

export interface SessionPanelProps {
  project: HubProject;
  name: string;
  branch: string | null;
  /** The branch is a commit the checkout is parked on. */
  detached?: boolean;
  /** null while the first snapshot is awaited. */
  board: BoardView | null;
  /** The session shown in the main area. */
  openId: string | null;
  view: ProjectViewMode;
  views: ProjectViewMode[];
  /** Overview with the background AI off and nothing built. */
  unavailable: (view: ProjectViewMode) => boolean;
  connection: ConnectionStatus;
  models: ModelInfo[];
  accounts: EngineAccountsView[];
  accountLabel: (card: CardView) => string | null;
  tabId: (view: ProjectViewMode) => string;
  paneId: (view: ProjectViewMode) => string;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onOpen: (cardId: string) => void;
  /** A project view was chosen: Board also leaves the open session. */
  onView: (view: ProjectViewMode) => void;
  onNewSession: (columnId: string) => void;
  /** Restarts the CLI of a running card in the card. */
  onRestart: (cardId: string) => void;
  send: (message: BoardClientMessage) => boolean;
}

interface Group {
  id: string;
  name: string;
  cards: CardView[];
}

interface OpenMenu {
  cardId: string;
  anchor: HTMLElement;
  point?: { x: number; y: number };
}

type PanelState = SessionPanelProps & {
  /** The panel replaced one the owner had the keyboard in: its toggle takes the focus. */
  focusToggle: boolean;
};

const NO_GROUPS: Group[] = [];
const SKELETONS = [0, 1, 2];
const OFFLINE_TIP = 'Turn on background AI in Settings to see the overview';

const groupsOf = (board: BoardView | null): Group[] =>
  board
    ? board.columns
        .map((column) => ({ id: column.id, name: column.name, cards: column.cardIds.flatMap((id) => (board.cards[id] ? [board.cards[id]] : [])) }))
        .filter((group) => group.cards.length > 0)
    : NO_GROUPS;

const toggleKeys = (): string => `${isMac() ? '⌘' : 'Ctrl'} B`;

/** Whether the keyboard was in the panel, or nowhere, so that it can follow the toggle; in the terminal or the board it stays. */
function focusIsHere(): boolean {
  const active = typeof document === 'undefined' ? null : document.activeElement;
  return !active || active === document.body || Boolean((active as Element).closest?.('.spanel'));
}

const isMenuKey = (event: KeyboardEvent): boolean => event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);

const BranchIcon = () => (
  <svg className="sico small" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5.5" r="1.5" /><path d="M4.5 5v6M11.5 7c0 2.5-2 3-7 4" />
  </svg>
);

const PanelIcon = () => (
  <svg className="sico" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5" /><path d="M6 3v10" /></svg>
);

const PlusIcon = () => (
  <svg className="sico" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" /></svg>
);

const MoreIcon = () => (
  <svg className="sico" viewBox="0 0 16 16" aria-hidden="true"><path className="bdots" d="M3.5 8h.01M8 8h.01M12.5 8h.01" /></svg>
);

const VIEW_ICONS: Record<ProjectViewMode, ReactElement> = {
  board: <svg className="sico" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="3.5" height="10" rx="1" /><rect x="6.5" y="3" width="3" height="6.5" rx="1" /><rect x="10.5" y="3" width="3.5" height="8" rx="1" /></svg>,
  overview: <svg className="sico" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="9" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="2.5" y="9" width="4.5" height="4.5" rx="1" /><rect x="9" y="9" width="4.5" height="4.5" rx="1" /></svg>,
  c4: <svg className="sico" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.5" /><rect x="5" y="5.5" width="6" height="5" rx="1" /></svg>,
};

/** The view the main area shows, as the views mark it; none while a session is open. */
const shownView = (openId: string | null, view: ProjectViewMode, views: ProjectViewMode[]): ProjectViewMode | null =>
  openId !== null ? null : views.includes(view) ? view : null;

/** Where the core is not reachable or not yet connected; nothing when it is open. */
export function ConnectionPill({ connection }: { connection: ConnectionStatus }) {
  if (connection === 'open') return null;
  return (
    <span className={`pb-conn ${connection}`} role="status">
      <span className="pb-conn-dot" aria-hidden="true" />
      {connection === 'closed' ? 'Core not reachable · reconnecting' : 'Connecting…'}
    </span>
  );
}

/**
 * One tab stop for a list of sessions: the open one, else the first, following the focus while it is inside. Arrows, Home and End move the
 * focus between the entries; nothing opens until Enter, Space or a click.
 */
function useRoving(ids: readonly string[], openId: string | null) {
  const nodes = useRef(new Map<string, HTMLElement>());
  const [lastFocus, setLastFocus] = useState<{ id: string; open: string | null } | null>(null);
  const stop = lastFocus !== null && lastFocus.open === openId && ids.includes(lastFocus.id)
    ? lastFocus.id
    : openId !== null && ids.includes(openId) ? openId : (ids[0] ?? null);

  // A session opened from elsewhere, such as the palette, comes into view in the list.
  const listed = openId !== null && ids.includes(openId);
  useEffect(() => {
    if (openId !== null) nodes.current.get(openId)?.scrollIntoView({ block: 'nearest' });
  }, [openId, listed]);

  const focus = (id: string | undefined): void => {
    if (id !== undefined) nodes.current.get(id)?.focus();
  };
  const bind = (id: string) => (node: HTMLElement | null) => {
    if (node) nodes.current.set(id, node);
    else nodes.current.delete(id);
  };
  const onFocus = (id: string) => () => setLastFocus({ id, open: openId });
  /** Handles an arrow, Home or End; true when it was one. */
  const move = (event: KeyboardEvent, id: string): boolean => {
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
    const at = ids.indexOf(id);
    const to = event.key === 'ArrowDown' ? at + 1 : event.key === 'ArrowUp' ? at - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? ids.length - 1 : null;
    if (to === null) return false;
    event.preventDefault();
    focus(ids[Math.min(Math.max(to, 0), ids.length - 1)]);
    return true;
  };
  return { stop, bind, focus, onFocus, move };
}

export function SessionPanel(props: SessionPanelProps) {
  // The panel and the rail replace each other, so the toggle the owner pressed goes. Its counterpart takes the focus, as long as the focus was here.
  const [shown, setShown] = useState(props.collapsed);
  const [focusToggle, setFocusToggle] = useState(false);
  if (shown !== props.collapsed) {
    setShown(props.collapsed);
    setFocusToggle(focusIsHere());
  }
  return props.collapsed ? <Rail {...props} focusToggle={focusToggle} /> : <Full {...props} focusToggle={focusToggle} />;
}

function Rail({ board, openId, view, views, unavailable, onOpen, onView, onNewSession, onToggleCollapsed, focusToggle }: PanelState) {
  const groups = groupsOf(board);
  const cards = groups.flatMap((group) => group.cards);
  const roving = useRoving(cards.map((card) => card.id), openId);
  const first = board?.columns[0]?.id;
  const selected = shownView(openId, view, views);

  return (
    <aside className="spanel is-collapsed" aria-label="Sessions">
      <button
        type="button"
        className="spanel-rail-btn"
        aria-label="Show sessions"
        aria-expanded={false}
        data-tip="Show sessions"
        data-keys={toggleKeys()}
        autoFocus={focusToggle}
        onClick={onToggleCollapsed}
      >
        <PanelIcon />
      </button>
      <button
        type="button"
        className="spanel-rail-btn spanel-rail-new"
        aria-label="New session"
        data-tip="New session"
        disabled={first === undefined}
        onClick={() => first !== undefined && onNewSession(first)}
      >
        <PlusIcon />
      </button>
      <div className="spanel-rail-views" role="group" aria-label="Project view">
        {views.map((entry) => (
          <button
            key={entry}
            type="button"
            className="spanel-rail-btn spanel-rail-view"
            aria-label={VIEW_LABELS[entry]}
            aria-current={selected === entry ? 'page' : undefined}
            aria-disabled={unavailable(entry) || undefined}
            data-tip={unavailable(entry) ? OFFLINE_TIP : VIEW_LABELS[entry]}
            onClick={() => {
              if (!unavailable(entry)) onView(entry);
            }}
          >
            {VIEW_ICONS[entry]}
          </button>
        ))}
      </div>
      <ul className="spanel-dots" aria-busy={board === null ? true : undefined}>
        {cards.map((card) => {
          const chip = statusChip(card);
          return (
            <li key={card.id}>
              <button
                ref={roving.bind(card.id)}
                type="button"
                className="spanel-dot"
                data-card-id={card.id}
                data-tip={card.title}
                data-sub={chip.tone === 'idle' ? ENGINE_NAMES[card.engine] : `${chip.text} · ${ENGINE_NAMES[card.engine]}`}
                aria-label={chip.tone === 'idle' ? card.title : `${card.title}, ${chip.text}`}
                aria-current={openId === card.id ? 'true' : undefined}
                tabIndex={roving.stop === card.id ? 0 : -1}
                onFocus={roving.onFocus(card.id)}
                onKeyDown={(event) => roving.move(event, card.id)}
                onClick={() => onOpen(card.id)}
              >
                <span className={`bdot ${card.status}`} aria-hidden="true" />
                {card.color && <span className="tag-dot" data-tag={card.color} aria-hidden="true" />}
              </button>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}

function Full({
  project, name, branch, detached = false, board, openId, view, views, unavailable, connection, models, accounts, accountLabel, tabId, paneId, onToggleCollapsed,
  onOpen, onView, onNewSession, onRestart, send, focusToggle,
}: PanelState) {
  const ids = useId();
  const groups = groupsOf(board);
  const cards = groups.flatMap((group) => group.cards);
  const roving = useRoving(cards.map((card) => card.id), openId);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [accountMenu, setAccountMenu] = useState<{ cardId: string; anchor: HTMLElement } | null>(null);
  const [switchAsk, setSwitchAsk] = useState<{ cardId: string; choice: AccountChoice; title: string; body: string } | null>(null);
  // One-shot: the row that takes the focus once the next render has laid out, as after a menu closes or a rename ends.
  const wanted = useRef<string | null>(null);
  const [, setTick] = useState(0);
  const focusRow = (id: string): void => {
    wanted.current = id;
    setTick((count) => count + 1);
  };
  const tabs = useRef(new Map<string, HTMLElement>());
  const first = board?.columns[0]?.id;
  const hintId = `${ids}-hint`;

  useLayoutEffect(() => {
    if (wanted.current === null) return;
    const id = wanted.current;
    wanted.current = null;
    roving.focus(id);
  });

  const menuCard = menu ? board?.cards[menu.cardId] : undefined;
  const accountCard = accountMenu ? board?.cards[accountMenu.cardId] : undefined;
  const confirmCard = confirming ? board?.cards[confirming] : undefined;

  const selected = shownView(openId, view, views);
  const available = views.filter((entry) => !unavailable(entry));
  const viewStop = selected ?? available[0] ?? null;

  const openMenu = (cardId: string, anchor: HTMLElement, point?: { x: number; y: number }): void => setMenu({ cardId, anchor, ...(point ? { point } : {}) });
  const closeMenu = (reason: MenuClose): void => {
    const cardId = menu?.cardId;
    setMenu(null);
    if (cardId && (reason === 'escape' || reason === 'tab')) focusRow(cardId);
  };

  const renamed = (card: CardView, title: string | null, via: Via): void => {
    if (title !== null && title !== card.title) send({ type: 'board.card.rename', cardId: card.id, title });
    setRenaming(null);
    if (via === 'key') focusRow(card.id);
  };

  const confirmDelete = (cardId: string): void => {
    // The card stays until the next snapshot drops it, so the focus moves on to its neighbour at once.
    const at = cards.findIndex((card) => card.id === cardId);
    const next = cards[at + 1]?.id ?? cards[at - 1]?.id;
    send({ type: 'board.card.delete', cardId });
    setConfirming(null);
    if (next !== undefined) focusRow(next);
  };

  const switchTo = (cardId: string, choice: AccountChoice): void => {
    send({ type: 'board.session.switch-account', requestId: crypto.randomUUID(), cardId, accountId: choice.id, ...SWITCH_SIZE });
    focusRow(cardId);
  };
  const pickAccount = (card: CardView) => (choice: AccountChoice): void => {
    if (choice.id === card.accountId) {
      focusRow(card.id);
      return;
    }
    const question = switchQuestion(card, choice);
    if (question) setSwitchAsk({ cardId: card.id, choice, ...question });
    else switchTo(card.id, choice);
  };
  const closeAccountMenu = (reason: MenuClose): void => {
    const cardId = accountMenu?.cardId;
    setAccountMenu(null);
    if (cardId && (reason === 'escape' || reason === 'tab')) focusRow(cardId);
  };

  const onRowKey = (event: KeyboardEvent<HTMLElement>, card: CardView): void => {
    if (event.nativeEvent.isComposing) return;
    if (isMenuKey(event)) {
      event.preventDefault();
      openMenu(card.id, event.currentTarget);
      return;
    }
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    if (event.key === 'F2' && plain) {
      event.preventDefault();
      setRenaming(card.id);
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && plain) {
      event.preventDefault();
      setConfirming(card.id);
    } else {
      roving.move(event, card.id);
    }
  };

  const onContextMenu = (event: MouseEvent<HTMLElement>, card: CardView): void => {
    if (renaming === card.id) return;
    event.preventDefault();
    openMenu(card.id, event.currentTarget, { x: event.clientX, y: event.clientY });
  };

  const onViewKey = (event: KeyboardEvent<HTMLButtonElement>, entry: ProjectViewMode): void => {
    // Arrows only move the focus: Enter, Space or a click select, so passing over Overview does not close the session that is open.
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    const next = step !== 0
      ? available[(available.indexOf(entry) + step + available.length) % available.length]
      : event.key === 'Home' ? available[0] : event.key === 'End' ? available[available.length - 1] : undefined;
    if (next === undefined) return;
    event.preventDefault();
    tabs.current.get(next)?.focus();
  };

  return (
    <aside className="spanel" aria-label="Sessions">
      <div className="spanel-head">
        <div className="spanel-id">
          {project.color && <span className="tag-dot spanel-tag" data-tag={project.color} aria-hidden="true" />}
          <h1 className="spanel-name" title={project.root}>{name}</h1>
          <button
            type="button"
            className="spanel-collapse"
            aria-label="Hide sessions"
            aria-expanded={true}
            data-tip="Hide sessions"
            data-keys={toggleKeys()}
            autoFocus={focusToggle}
            onClick={onToggleCollapsed}
          >
            <PanelIcon />
          </button>
        </div>
        {branch && (
          <span className="spanel-branch" title={detached ? `Detached at ${branch}` : branch}>
            <BranchIcon />
            <span className="spanel-mono">{branch}</span>
          </span>
        )}
        <ConnectionPill connection={connection} />
      </div>
      <button type="button" className="spanel-new" aria-label="New session" disabled={first === undefined} onClick={() => first !== undefined && onNewSession(first)}>
        <PlusIcon />
        New session
      </button>
      <div className="spanel-views" role="tablist" aria-label="Project view" aria-orientation="vertical">
        {views.map((entry) => (
          <button
            key={entry}
            ref={(node) => {
              if (node) tabs.current.set(entry, node);
              else tabs.current.delete(entry);
            }}
            id={tabId(entry)}
            type="button"
            role="tab"
            className="spanel-view"
            aria-controls={entry === 'board' || entry === view ? paneId(entry) : undefined}
            aria-selected={selected === entry}
            aria-disabled={unavailable(entry) || undefined}
            title={unavailable(entry) ? OFFLINE_TIP : undefined}
            tabIndex={viewStop === entry ? 0 : -1}
            onClick={() => {
              if (!unavailable(entry)) onView(entry);
            }}
            onKeyDown={(event) => onViewKey(event, entry)}
          >
            {VIEW_ICONS[entry]}
            {VIEW_LABELS[entry]}
          </button>
        ))}
      </div>
      <div className="spanel-list" role="group" aria-label="Sessions by column" aria-describedby={hintId} aria-busy={board === null ? true : undefined}>
        {board === null && SKELETONS.map((index) => (
          <div key={index} className="spanel-skel" aria-hidden="true">
            <span className="spanel-skel-dot" />
            <span className="spanel-skel-bar" style={{ width: `${72 - index * 14}%` }} />
          </div>
        ))}
        {board !== null && groups.length === 0 && <p className="spanel-empty">No sessions yet. New session starts one.</p>}
        {groups.map((group) => {
          const headingId = `${ids}-col-${group.id}`;
          return (
            <section key={group.id} aria-labelledby={headingId}>
              <h3 id={headingId} className="spanel-col">
                {group.name}
                <span className="spanel-count">{group.cards.length}</span>
              </h3>
              <ul className="spanel-cards">
                {group.cards.map((card) => {
                  const chip = statusChip(card);
                  const context = shownContext(card);
                  const percent = context === null ? null : contextPercent(context);
                  const open = openId === card.id;
                  return (
                    <li key={card.id} className={`spanel-item${menu?.cardId === card.id ? ' has-menu' : ''}`} onContextMenu={(event) => onContextMenu(event, card)}>
                      {renaming === card.id ? (
                        <div className="spanel-edit">
                          <span className={`bdot ${card.status}`} aria-hidden="true" />
                          <NameInput
                            initial={card.title}
                            label="Session title"
                            maxLength={MAX_CARD_TITLE}
                            className="spanel-input"
                            onSave={(title, via) => renamed(card, title, via)}
                            onCancel={(via) => renamed(card, null, via)}
                          />
                        </div>
                      ) : (
                        <>
                          <button
                            ref={roving.bind(card.id)}
                            type="button"
                            className="spanel-row"
                            data-card-id={card.id}
                            aria-current={open ? 'true' : undefined}
                            tabIndex={roving.stop === card.id ? 0 : -1}
                            onFocus={roving.onFocus(card.id)}
                            onKeyDown={(event) => onRowKey(event, card)}
                            onClick={() => onOpen(card.id)}
                          >
                            <span className={`bdot ${card.status}`} aria-hidden="true" />
                            <span className="spanel-text">
                              <span className="spanel-line">
                                <span className="spanel-title" title={card.title}>{card.title}</span>
                              </span>
                              <span className="spanel-sub">
                                {chip.tone !== 'idle' && <span className={`spanel-state ${chip.tone}`}>{chip.text}</span>}
                                <span className="spanel-meta" title={metaParts(card, models, accountLabel(card)).join(' · ')}>
                                  {ENGINE_NAMES[card.engine]}
                                  {percent !== null && context !== null && (
                                    <span className={`spanel-pct ${context.window === null ? 'ok' : levelOf(context.used / context.window)}`}> · {percent}%</span>
                                  )}
                                </span>
                                {card.color && <span className="tag-dot" data-tag={card.color} role="img" aria-label={tagName(card.color)} />}
                              </span>
                            </span>
                          </button>
                          <button
                            type="button"
                            className="spanel-more"
                            tabIndex={-1}
                            aria-label={`Actions for ${card.title}`}
                            aria-haspopup="menu"
                            aria-expanded={menu?.cardId === card.id}
                            data-menu-anchor=""
                            onClick={(event) => {
                              event.stopPropagation();
                              if (menu?.cardId === card.id) setMenu(null);
                              else openMenu(card.id, event.currentTarget);
                            }}
                          >
                            <MoreIcon />
                          </button>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
      <span id={hintId} className="bsr">Enter opens the session. F2 renames it, Delete deletes it, Shift+F10 opens its menu.</span>
      {menuCard && menu && (
        <CardMenu
          key={menuCard.id}
          card={menuCard}
          anchor={menu.anchor}
          point={menu.point}
          onRename={() => setRenaming(menuCard.id)}
          onRestart={() => {
            onRestart(menuCard.id);
            focusRow(menuCard.id);
          }}
          onStop={() => {
            send({ type: 'board.session.stop', cardId: menuCard.id });
            focusRow(menuCard.id);
          }}
          onSwitchAccount={canSwitch(menuCard, accounts) ? () => setAccountMenu({ cardId: menuCard.id, anchor: menu.anchor }) : undefined}
          onColor={(color) => {
            send({ type: 'board.card.color', cardId: menuCard.id, color });
            focusRow(menuCard.id);
          }}
          onDelete={() => setConfirming(menuCard.id)}
          onClose={closeMenu}
        />
      )}
      {accountCard && accountMenu && (
        <AccountMenu card={accountCard} accounts={accounts} anchor={accountMenu.anchor} onPick={pickAccount(accountCard)} onClose={closeAccountMenu} />
      )}
      {switchAsk && (
        <ConfirmDialog
          title={switchAsk.title}
          body={switchAsk.body}
          confirm="Switch"
          onConfirm={() => {
            setSwitchAsk(null);
            switchTo(switchAsk.cardId, switchAsk.choice);
          }}
          onCancel={() => {
            setSwitchAsk(null);
            focusRow(switchAsk.cardId);
          }}
        />
      )}
      {confirmCard && (
        <ConfirmDialog
          {...deleteQuestion(confirmCard)}
          confirm="Delete"
          danger
          onConfirm={() => confirmDelete(confirmCard.id)}
          onCancel={() => {
            setConfirming(null);
            focusRow(confirmCard.id);
          }}
        />
      )}
    </aside>
  );
}
