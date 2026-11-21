import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { MAX_COLUMNS, type BoardClientMessage, type BoardView, type CardView, type EngineAccountsView, type ModelInfo } from '@ide/protocol';
import { AccountMenu, canSwitch, switchQuestion, type AccountChoice } from './AccountMenu';
import { BoardCard, type DragLook } from './BoardCard';
import { CardMenu, type MenuClose } from './CardMenu';
import { AddColumn, ColumnHeader, PlusIcon, type ColumnTone, type Via } from './ColumnHeader';
import { ConfirmDialog } from './ConfirmDialog';
import {
  deleteQuestion, FILTER_EMPTY, FILTERS, filterCards, filterCounts, filteredMove, heirOf, insertionIndex, moveCardIn, neighbourCard, placeOf, SWITCH_SIZE, withoutColumn,
  type ArrowKey, type BoardFilter, type CardPlace,
} from './board-model';
import { useSettle } from './use-settle';
import './board.css';

export interface BoardScreenProps {
  board: BoardView;
  send: (message: BoardClientMessage) => void;
  onOpen: (cardId: string) => void;
  onNewSession: (columnId: string) => void;
  /** Restarts the CLI of a running card in the card. */
  onRestart: (cardId: string) => void;
  /** The model catalog, so cards name their model; without an entry a model shows as its id. */
  models: ModelInfo[];
  /** The account a card runs under, as its meta line names it; null leaves it out. */
  accountLabel?: (card: CardView) => string | null;
  /** Each engine's accounts: a card's menu offers to switch an agent card whose engine has some. */
  accounts?: EngineAccountsView[];
}

interface OpenMenu {
  cardId: string;
  anchor: HTMLElement;
  point?: { x: number; y: number };
}

interface Held {
  cardId: string;
  origin: CardPlace;
  place: CardPlace;
}

interface Drag {
  cardId: string;
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  look: DragLook;
  height: number;
  active: boolean;
  /** The drop place on the board, and the slot's index among the cards the column shows. */
  target: (CardPlace & { shownIndex: number }) | null;
}

/** A column delete that moved cards waits this long for Undo before the core hears of it. */
const UNDO_MS = 6_000;

interface Removal {
  columnId: string;
  heir: string;
  moved: number;
  /** The board the delete was sent on: the column stays hidden until a newer snapshot replaces it. Null while Undo is still offered. */
  sentOn: BoardView | null;
}

const ARROWS = new Set<string>(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const DRAG_THRESHOLD = 4;
const SCROLL_EDGE = 48;
const SCROLL_MAX = 16;

const samePlace = (a: CardPlace, b: CardPlace): boolean => a.columnId === b.columnId && a.toIndex === b.toIndex;

// Pixels per frame: faster the closer the pointer is to the edge, full speed past it.
const scrollStep = (low: number, high: number, at: number): number => {
  const speed = (distance: number) => Math.ceil((1 - Math.max(0, distance) / SCROLL_EDGE) * SCROLL_MAX);
  if (at < low + SCROLL_EDGE) return -speed(at - low);
  if (at > high - SCROLL_EDGE) return speed(high - at);
  return 0;
};

function columnTone(board: BoardView, cardIds: string[]): ColumnTone {
  const statuses = cardIds.map((id) => board.cards[id]?.status);
  return statuses.includes('needs-you') ? 'needs-you' : statuses.includes('working') ? 'working' : 'idle';
}

function whereIs(board: BoardView, place: CardPlace): string {
  const column = board.columns.find((entry) => entry.id === place.columnId);
  return column ? `${column.name}, position ${place.toIndex + 1} of ${column.cardIds.length}` : '';
}

const NO_ACCOUNTS: EngineAccountsView[] = [];

export function BoardScreen({ board, send, onOpen, onNewSession, onRestart, models, accountLabel, accounts = NO_ACCOUNTS }: BoardScreenProps) {
  const [filter, setFilter] = useState<BoardFilter>('all');
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [accountMenu, setAccountMenu] = useState<{ cardId: string; anchor: HTMLElement } | null>(null);
  const [switchAsk, setSwitchAsk] = useState<{ cardId: string; choice: AccountChoice; title: string; body: string } | null>(null);
  const [held, setHeld] = useState<Held | null>(null);
  // A move sent to the core shows at once and holds until the next snapshot replaces the board.
  const [pending, setPending] = useState<{ base: BoardView; cardId: string; place: CardPlace } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [drag, setDrag] = useState<Drag | null>(null);
  const [removals, setRemovals] = useState<Removal[]>([]);
  const [, setFocusTick] = useState(0);
  // One-shot: read by this render, cleared once it has been laid out, so a later remount does not take focus again.
  const focusRequest = useRef<{ kind: 'card' | 'name'; id: string } | null>(null);
  const wanted = focusRequest.current;
  useLayoutEffect(() => {
    focusRequest.current = null;
  });
  const hints = useId();
  const colsRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const moved = pending && pending.base === board ? moveCardIn(board, pending.cardId, pending.place) : board;
  const hiding = removals.filter((entry) => entry.sentOn === null || entry.sentOn === board);
  const settled = hiding.reduce((view, entry) => withoutColumn(view, entry.columnId), moved);
  const offered = removals.find((entry) => entry.sentOn === null);
  // A card the snapshot no longer has cannot stay picked up.
  const holding = held && placeOf(settled, held.cardId) ? held : null;
  const preview = holding ? moveCardIn(settled, holding.cardId, holding.place) : settled;
  const shown = filterCards(preview, filter);
  const counts = filterCounts(settled);
  const dragging = drag?.active ? drag : null;
  useSettle(colsRef, dragging !== null);

  const requestFocus = (kind: 'card' | 'name', id: string) => {
    focusRequest.current = { kind, id };
    setFocusTick((tick) => tick + 1);
  };

  const commit = (cardId: string, place: CardPlace) => {
    const from = placeOf(live.current.settled, cardId);
    if (!from || samePlace(from, place)) return;
    setPending({ base: live.current.board, cardId, place });
    live.current.send({ type: 'board.card.move', cardId, columnId: place.columnId, toIndex: place.toIndex });
  };

  const live = useRef({ board, settled, send, commit });
  live.current = { board, settled, send, commit };
  const dragRef = useRef<Drag | null>(null);
  const suppressClick = useRef(false);

  // The column delete the Undo toast holds back; any way out of the board sends it.
  const unsent = useRef<string | null>(null);
  const undoTimer = useRef(0);
  const sendUnsent = (): boolean => {
    window.clearTimeout(undoTimer.current);
    const columnId = unsent.current;
    unsent.current = null;
    if (columnId === null) return false;
    live.current.send({ type: 'board.column.delete', columnId });
    return true;
  };
  const expire = () => {
    if (sendUnsent()) setRemovals((current) => current.map((entry) => (entry.sentOn === null ? { ...entry, sentOn: live.current.board } : entry)));
  };
  useEffect(() => {
    const flush = () => void sendUnsent();
    window.addEventListener('pagehide', flush);
    const stopWatching = window.coderayDesktop?.onQuitRequest?.(flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      stopWatching?.();
      flush();
    };
  }, []);

  const pointer = useMemo(() => {
    let frame = 0;
    const dropTarget = (x: number, y: number, cardId: string): Drag['target'] => {
      const column = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-column-id]');
      const columnId = column?.dataset.columnId;
      if (!column || !columnId) return null;
      const cards = [...column.querySelectorAll<HTMLElement>('[data-card-id]')].filter((element) => element.dataset.cardId !== cardId);
      const before = cards.findIndex((element) => {
        const rect = element.getBoundingClientRect();
        return y < rect.top + rect.height / 2;
      });
      const shownIndex = before < 0 ? cards.length : before;
      const all = (live.current.settled.columns.find((entry) => entry.id === columnId)?.cardIds ?? []).filter((id) => id !== cardId);
      return { columnId, shownIndex, toIndex: insertionIndex(all, cards.map((element) => element.dataset.cardId ?? ''), shownIndex) };
    };
    const inScroller = (x: number, y: number): boolean => {
      const rect = scrollRef.current?.getBoundingClientRect();
      return !!rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };
    const update = (x: number, y: number) => {
      const current = dragRef.current;
      if (!current) return;
      // Over the gap between columns the slot stays where it was; outside the board it goes.
      const target = dropTarget(x, y, current.cardId) ?? (inScroller(x, y) ? current.target : null);
      const next: Drag = { ...current, x, y, active: true, look: { ...current.look, dx: x - current.startX, dy: y - current.startY }, target };
      dragRef.current = next;
      setDrag(next);
    };
    const scroll = () => {
      frame = 0;
      const current = dragRef.current;
      const box = scrollRef.current;
      if (!current?.active || !box) return;
      const rect = box.getBoundingClientRect();
      const dx = scrollStep(rect.left, rect.right, current.x);
      const dy = scrollStep(rect.top, rect.bottom, current.y);
      if (dx !== 0 || dy !== 0) {
        box.scrollBy(dx, dy);
        update(current.x, current.y);
      }
      frame = window.requestAnimationFrame(scroll);
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', stop);
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
      if (!dragRef.current) return;
      dragRef.current = null;
      setDrag(null);
    };
    const move = (event: globalThis.PointerEvent) => {
      const current = dragRef.current;
      if (!current || event.pointerId !== current.pointerId) return;
      // The button came up where no pointerup reached the window.
      if (event.buttons === 0) {
        stop();
        return;
      }
      if (!current.active && Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < DRAG_THRESHOLD) return;
      update(event.clientX, event.clientY);
      if (!frame) frame = window.requestAnimationFrame(scroll);
    };
    const up = (event: globalThis.PointerEvent) => {
      const current = dragRef.current;
      if (!current || event.pointerId !== current.pointerId) return;
      if (current.active) {
        // The click that ends a drag is not an open; it fires in this same task, before the timer.
        suppressClick.current = true;
        window.setTimeout(() => { suppressClick.current = false; }, 0);
        const target = dropTarget(event.clientX, event.clientY, current.cardId) ? current.target : null;
        if (target) live.current.commit(current.cardId, target);
      }
      stop();
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || !dragRef.current?.active) return;
      event.preventDefault();
      event.stopPropagation();
      stop();
    };
    const start = (cardId: string, event: PointerEvent<HTMLDivElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      dragRef.current = {
        cardId, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, height: rect.height, active: false, target: null,
        look: { left: rect.left, top: rect.top, width: rect.width, dx: 0, dy: 0 },
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', stop);
      window.addEventListener('keydown', escape, true);
      window.addEventListener('blur', stop);
    };
    return { start, cancel: stop };
  }, []);

  useEffect(() => () => pointer.cancel(), [pointer]);

  // A keyboard pick-up ends when the owner presses anywhere but the card or leaves the window.
  const heldId = holding?.cardId ?? null;
  useEffect(() => {
    if (!heldId) return;
    const drop = (event: Event) => {
      if (event.type === 'pointerdown' && (event.target as Element | null)?.closest('[data-card-id]')?.getAttribute('data-card-id') === heldId) return;
      setHeld(null);
      setAnnouncement('Move cancelled.');
    };
    document.addEventListener('pointerdown', drop, true);
    window.addEventListener('blur', drop);
    return () => {
      document.removeEventListener('pointerdown', drop, true);
      window.removeEventListener('blur', drop);
    };
  }, [heldId]);

  const onPointerDown = (cardId: string) => (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || holding || dragRef.current || renaming === cardId) return;
    pointer.start(cardId, event);
  };

  const openMenu = (cardId: string) => (anchor: HTMLElement, point?: { x: number; y: number }) => {
    if (holding || dragging) return;
    // The … button closes the menu it opened; a right-click always opens a fresh one at the pointer.
    setMenu((open) => (open?.cardId === cardId && open.anchor === anchor && !point ? null : { cardId, anchor, point }));
  };

  const closeMenu = (reason: MenuClose) => {
    const cardId = menu?.cardId;
    setMenu(null);
    if (cardId && (reason === 'escape' || reason === 'tab')) requestFocus('card', cardId);
  };

  const renamed = (cardId: string) => (title: string | null, via: Via) => {
    const card = settled.cards[cardId];
    if (title !== null && card && title !== card.title) send({ type: 'board.card.rename', cardId, title });
    setRenaming(null);
    if (via === 'key') requestFocus('card', cardId);
  };

  const confirmDelete = (cardId: string) => {
    // The card stays until the next snapshot drops it, so focus moves on to its neighbour at once.
    const next = neighbourCard(shown, cardId, 'ArrowDown') ?? neighbourCard(shown, cardId, 'ArrowUp');
    const columnId = placeOf(shown, cardId)?.columnId;
    send({ type: 'board.card.delete', cardId });
    setConfirming(null);
    if (next) requestFocus('card', next);
    else if (columnId) requestFocus('name', columnId);
  };

  const switchTo = (cardId: string, choice: AccountChoice) => {
    send({ type: 'board.session.switch-account', requestId: crypto.randomUUID(), cardId, accountId: choice.id, ...SWITCH_SIZE });
    requestFocus('card', cardId);
  };

  const pickAccount = (card: CardView) => (choice: AccountChoice) => {
    if (choice.id === card.accountId) {
      requestFocus('card', card.id);
      return;
    }
    const question = switchQuestion(card, choice);
    if (question) setSwitchAsk({ cardId: card.id, choice, ...question });
    else switchTo(card.id, choice);
  };

  const closeAccountMenu = (reason: MenuClose) => {
    const cardId = accountMenu?.cardId;
    setAccountMenu(null);
    if (cardId && (reason === 'escape' || reason === 'tab')) requestFocus('card', cardId);
  };

  const cancelDelete = (cardId: string) => {
    setConfirming(null);
    requestFocus('card', cardId);
  };

  const onKey = (cardId: string) => (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.nativeEvent.isComposing) return;
    const { key } = event;
    const title = settled.cards[cardId]?.title ?? 'Card';
    if (holding?.cardId === cardId) {
      if (key === 'Enter' || key === ' ') {
        event.preventDefault();
        setHeld(null);
        commit(cardId, holding.place);
        setAnnouncement(`Dropped ${title}. ${whereIs(preview, holding.place)}.`);
      } else if (key === 'Escape') {
        event.preventDefault();
        setHeld(null);
        setAnnouncement(`Move cancelled. ${title} is back in ${whereIs(settled, holding.origin)}.`);
      } else if (ARROWS.has(key)) {
        event.preventDefault();
        const place = filteredMove(preview, filter, cardId, key as ArrowKey);
        if (!place) return;
        setHeld({ ...holding, place });
        setAnnouncement(whereIs(moveCardIn(settled, cardId, place), place));
      }
      requestFocus('card', cardId);
      return;
    }
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    if (key === 'F2' && plain) {
      event.preventDefault();
      setRenaming(cardId);
    } else if ((key === 'Delete' || key === 'Backspace') && plain) {
      event.preventDefault();
      setConfirming(cardId);
    } else if (key === ' ') {
      event.preventDefault();
      const origin = placeOf(settled, cardId);
      if (!origin || dragging) return;
      setHeld({ cardId, origin, place: origin });
      setAnnouncement(`Picked up ${title}. Arrow keys move it, Enter drops it, Escape cancels.`);
    } else if (key === 'Enter') {
      event.preventDefault();
      onOpen(cardId);
    } else if (ARROWS.has(key)) {
      event.preventDefault();
      const next = neighbourCard(shown, cardId, key as ArrowKey);
      if (next) requestFocus('card', next);
    }
  };

  const onCardClick = (cardId: string) => () => {
    if (suppressClick.current || holding || renaming === cardId) return;
    onOpen(cardId);
  };

  const deleteColumn = (index: number) => () => {
    const column = settled.columns[index];
    if (!column) return;
    expire();
    // Its cards go to the column on the left, so focus does too; the first column hands over to the next one.
    const heir = heirOf(settled, column.id);
    if (column.cardIds.length === 0 || !heir) {
      send({ type: 'board.column.delete', columnId: column.id });
    } else {
      unsent.current = column.id;
      const fresh: Removal = { columnId: column.id, heir: heir.name, moved: column.cardIds.length, sentOn: null };
      setRemovals((current) => [...current.filter((entry) => entry.sentOn === null || entry.sentOn === live.current.board), fresh]);
      undoTimer.current = window.setTimeout(expire, UNDO_MS);
    }
    if (heir) requestFocus('name', heir.id);
  };

  // Cmd/Ctrl+Z takes back a column delete for as long as its toast shows, unless the owner is typing in a field.
  const undoKey = useRef<(event: globalThis.KeyboardEvent) => void>(() => undefined);
  undoKey.current = (event) => {
    if (unsent.current === null || event.defaultPrevented || event.isComposing) return;
    if (event.code !== 'KeyZ' || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
    if ((event.target as Element | null)?.closest?.('input, textarea, select, [contenteditable]')) return;
    event.preventDefault();
    undoDelete();
  };
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => undoKey.current(event);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const undoDelete = () => {
    const columnId = unsent.current;
    window.clearTimeout(undoTimer.current);
    unsent.current = null;
    setRemovals((current) => current.filter((entry) => entry.sentOn !== null));
    if (columnId) requestFocus('name', columnId);
  };

  const columns = shown.columns.length;
  const blank = counts.all === 0;
  const unmatched = !blank && filter !== 'all' && shown.columns.every((column) => column.cardIds.length === 0);
  const style = { '--board-cols': columns } as CSSProperties;
  const menuCard = menu ? settled.cards[menu.cardId] : undefined;
  const confirmCard = confirming ? settled.cards[confirming] : undefined;
  const accountCard = accountMenu ? settled.cards[accountMenu.cardId] : undefined;

  return (
    <div className={dragging ? 'board is-dragging' : 'board'}>
      <div className="board-bar">
        {!blank && (
          <>
            <div className="board-filters" role="group" aria-label="Filter sessions">
              {FILTERS.map((entry) => (
                <button key={entry.id} type="button" className="bfilter" aria-pressed={filter === entry.id} onClick={() => setFilter(entry.id)}>
                  {entry.label}
                  <span className="bnum">{counts[entry.id]}</span>
                </button>
              ))}
            </div>
            {shown.columns[0] && (
              <button type="button" className="bbtn" onClick={() => onNewSession(shown.columns[0]!.id)}>
                <PlusIcon />
                New session
              </button>
            )}
          </>
        )}
      </div>
      <div className="board-body">
        <div className="board-scroll" ref={scrollRef}>
          {!unmatched && (
            <div className="board-cols" style={style} ref={colsRef}>
              {shown.columns.map((column, index) => {
                const others = dragging ? column.cardIds.filter((id) => id !== dragging.cardId) : column.cardIds;
                const slotAt = dragging?.target?.columnId === column.id ? dragging.target.shownIndex : -1;
                const slot = <div key="drop-slot" className="bslot" style={{ height: dragging?.height }} aria-hidden="true" />;
                const renderCard = (id: string) => {
                  const card = shown.cards[id];
                  if (!card) return null;
                  return (
                    <BoardCard
                      key={id}
                      card={card}
                      models={models}
                      account={accountLabel?.(card) ?? null}
                      held={holding?.cardId === id}
                      drag={dragging?.cardId === id ? dragging.look : null}
                      wantFocus={wanted?.kind === 'card' && wanted.id === id}
                      hintId={`${hints}-card`}
                      renaming={renaming === id}
                      menuOpen={menu?.cardId === id}
                      onKeyDown={onKey(id)}
                      onPointerDown={onPointerDown(id)}
                      onClick={onCardClick(id)}
                      onMenu={openMenu(id)}
                      onRenamed={renamed(id)}
                    />
                  );
                };
                const items = others.flatMap((id, at) => (at === slotAt ? [slot, renderCard(id)] : [renderCard(id)]));
                if (slotAt === others.length) items.push(slot);
                if (dragging && column.cardIds.includes(dragging.cardId)) items.push(renderCard(dragging.cardId));
                return (
                  <div key={column.id} className="bcol" role="group" data-column-id={column.id} aria-label={column.name}>
                    <ColumnHeader
                      column={column}
                      index={index}
                      count={others.length}
                      tone={columnTone(settled, settled.columns[index]?.cardIds ?? [])}
                      columns={columns}
                      focusName={wanted?.kind === 'name' && wanted.id === column.id}
                      hintId={`${hints}-column`}
                      send={send}
                      onDelete={deleteColumn(index)}
                    />
                    <div className="bcol-body">
                      {items}
                      <button type="button" className="bghost badd" onClick={() => onNewSession(column.id)}>
                        <PlusIcon />
                        New session
                      </button>
                    </div>
                  </div>
                );
              })}
              {columns < MAX_COLUMNS && <AddColumn send={send} />}
            </div>
          )}
        </div>
        {blank && shown.columns[0] && (
          <div className="board-blank">
            <p className="board-blank-line">No sessions yet</p>
            <button type="button" className="bbtn" onClick={() => onNewSession(shown.columns[0]!.id)}>
              <PlusIcon />
              New session
            </button>
          </div>
        )}
        {unmatched && (
          <div className="board-blank">
            <p className="board-blank-line">{FILTER_EMPTY[filter as Exclude<BoardFilter, 'all'>]}</p>
            <button type="button" className="bghost" onClick={() => setFilter('all')}>Show all</button>
          </div>
        )}
      </div>
      {offered && (
        <div className="board-toast" role="status">
          <span className="board-toast-text">{offered.moved === 1 ? '1 session' : `${offered.moved} sessions`} moved to {offered.heir}</span>
          <span className="board-toast-sep" aria-hidden="true">·</span>
          <button type="button" className="board-toast-undo" onClick={undoDelete}>Undo</button>
        </div>
      )}
      {menuCard && menu && (
        <CardMenu
          card={menuCard}
          anchor={menu.anchor}
          point={menu.point}
          onRename={() => setRenaming(menuCard.id)}
          onRestart={() => {
            onRestart(menuCard.id);
            requestFocus('card', menuCard.id);
          }}
          onStop={() => {
            send({ type: 'board.session.stop', cardId: menuCard.id });
            requestFocus('card', menuCard.id);
          }}
          onSwitchAccount={canSwitch(menuCard, accounts) ? () => setAccountMenu({ cardId: menuCard.id, anchor: menu.anchor }) : undefined}
          onColor={(color) => {
            send({ type: 'board.card.color', cardId: menuCard.id, color });
            requestFocus('card', menuCard.id);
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
            requestFocus('card', switchAsk.cardId);
          }}
        />
      )}
      {confirmCard && (
        <ConfirmDialog
          {...deleteQuestion(confirmCard)}
          confirm="Delete"
          danger
          onConfirm={() => confirmDelete(confirmCard.id)}
          onCancel={() => cancelDelete(confirmCard.id)}
        />
      )}
      <span id={`${hints}-card`} className="bsr">Enter opens the session. Space picks the card up, arrow keys move it. F2 renames it, Delete deletes it, Shift+F10 opens its menu.</span>
      <span id={`${hints}-column`} className="bsr">Enter or F2 renames the column.</span>
      <div className="bsr" aria-live="assertive">{announcement}</div>
    </div>
  );
}
