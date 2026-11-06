import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { MAX_COLUMNS, type BoardClientMessage, type BoardView, type CardView } from '@ide/protocol';
import { BoardCard, type DragLook } from './BoardCard';
import { AddColumn, ColumnHeader, PlusIcon, type ColumnTone } from './ColumnHeader';
import { FILTERS, filterCards, filterCounts, keyboardMove, moveCardIn, neighbourCard, placeOf, type ArrowKey, type BoardFilter, type CardPlace } from './board-model';
import './board.css';

export interface BoardScreenProps {
  board: BoardView;
  send: (message: BoardClientMessage) => void;
  onOpen: (cardId: string) => void;
  onNewSession: (columnId: string) => void;
  /** The account a card runs under, as its meta line names it; null leaves it out. */
  accountLabel?: (card: CardView) => string | null;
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
  look: DragLook;
  height: number;
  active: boolean;
  /** The drop place on the board, and the slot's index among the cards the column shows. */
  target: (CardPlace & { shownIndex: number }) | null;
}

const ARROWS = new Set<string>(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const DRAG_THRESHOLD = 4;

const samePlace = (a: CardPlace, b: CardPlace): boolean => a.columnId === b.columnId && a.toIndex === b.toIndex;

function columnTone(board: BoardView, cardIds: string[]): ColumnTone {
  const statuses = cardIds.map((id) => board.cards[id]?.status);
  return statuses.includes('needs-you') ? 'needs-you' : statuses.includes('working') ? 'working' : 'idle';
}

function whereIs(board: BoardView, place: CardPlace): string {
  const column = board.columns.find((entry) => entry.id === place.columnId);
  return column ? `${column.name}, position ${place.toIndex + 1} of ${column.cardIds.length}` : '';
}

export function BoardScreen({ board, send, onOpen, onNewSession, accountLabel }: BoardScreenProps) {
  const [filter, setFilter] = useState<BoardFilter>('all');
  const [held, setHeld] = useState<Held | null>(null);
  // A move sent to the core shows at once and holds until the next snapshot replaces the board.
  const [pending, setPending] = useState<{ base: BoardView; cardId: string; place: CardPlace } | null>(null);
  const [focus, setFocus] = useState({ cardId: '', token: 0 });
  const [announcement, setAnnouncement] = useState('');
  const [drag, setDrag] = useState<Drag | null>(null);

  const settled = pending && pending.base === board ? moveCardIn(board, pending.cardId, pending.place) : board;
  const preview = held ? moveCardIn(settled, held.cardId, held.place) : settled;
  const shown = filterCards(preview, filter);
  const counts = filterCounts(settled);

  const focusCard = (cardId: string) => setFocus((previous) => ({ cardId, token: previous.token + 1 }));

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

  const pointer = useMemo(() => {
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
      // The column may hide cards behind a filter: drop next to the card shown there, at its place among all of them.
      const others = (live.current.settled.columns.find((entry) => entry.id === columnId)?.cardIds ?? []).filter((id) => id !== cardId);
      const anchor = cards[shownIndex] ?? cards[shownIndex - 1];
      const at = anchor ? others.indexOf(anchor.dataset.cardId ?? '') : -1;
      const toIndex = at < 0 ? 0 : anchor === cards[shownIndex] ? at : at + 1;
      return { columnId, toIndex, shownIndex };
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('keydown', escape, true);
      dragRef.current = null;
      setDrag(null);
    };
    const move = (event: globalThis.PointerEvent) => {
      const current = dragRef.current;
      if (!current || event.pointerId !== current.pointerId) return;
      const dx = event.clientX - current.startX;
      const dy = event.clientY - current.startY;
      if (!current.active && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      const next: Drag = { ...current, active: true, look: { ...current.look, dx, dy }, target: dropTarget(event.clientX, event.clientY, current.cardId) ?? current.target };
      dragRef.current = next;
      setDrag(next);
    };
    const up = (event: globalThis.PointerEvent) => {
      const current = dragRef.current;
      if (!current || event.pointerId !== current.pointerId) return;
      if (current.active) {
        // The click that ends a drag is not an open; it fires in this same task, before the timer.
        suppressClick.current = true;
        window.setTimeout(() => { suppressClick.current = false; }, 0);
        if (current.target) live.current.commit(current.cardId, current.target);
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
        cardId, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, height: rect.height, active: false, target: null,
        look: { left: rect.left, top: rect.top, width: rect.width, dx: 0, dy: 0 },
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', stop);
      window.addEventListener('keydown', escape, true);
    };
    return { start };
  }, []);

  const onPointerDown = (cardId: string) => (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || held || dragRef.current) return;
    pointer.start(cardId, event);
  };

  const onKey = (cardId: string) => (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.nativeEvent.isComposing) return;
    const { key } = event;
    const title = settled.cards[cardId]?.title ?? 'Card';
    if (held?.cardId === cardId) {
      if (key === 'Enter' || key === ' ') {
        event.preventDefault();
        setHeld(null);
        commit(cardId, held.place);
        setAnnouncement(`Dropped ${title}. ${whereIs(preview, held.place)}.`);
      } else if (key === 'Escape') {
        event.preventDefault();
        setHeld(null);
        setAnnouncement(`Move cancelled. ${title} is back in ${whereIs(settled, held.origin)}.`);
      } else if (ARROWS.has(key)) {
        event.preventDefault();
        const place = keyboardMove(preview, cardId, key as ArrowKey);
        if (!place) return;
        setHeld({ ...held, place });
        setAnnouncement(whereIs(moveCardIn(settled, cardId, place), place));
      }
      focusCard(cardId);
      return;
    }
    if (key === ' ') {
      event.preventDefault();
      const origin = placeOf(settled, cardId);
      if (!origin || drag) return;
      setHeld({ cardId, origin, place: origin });
      setAnnouncement(`Picked up ${title}. Arrow keys move it, Enter drops it, Escape cancels.`);
    } else if (key === 'Enter') {
      event.preventDefault();
      onOpen(cardId);
    } else if (ARROWS.has(key)) {
      event.preventDefault();
      const next = neighbourCard(shown, cardId, key as ArrowKey);
      if (next) focusCard(next);
    }
  };

  const onCardClick = (cardId: string) => () => {
    if (suppressClick.current || held) return;
    onOpen(cardId);
  };

  const dragging = drag?.active ? drag : null;
  const columns = shown.columns.length;
  const style = { '--board-cols': columns } as CSSProperties;

  return (
    <div className={dragging ? 'board is-dragging' : 'board'}>
      <div className="board-bar">
        {counts.all === 0 ? (
          <p className="board-empty">No sessions yet</p>
        ) : (
          <nav className="board-filters" aria-label="Filter sessions">
            {FILTERS.map((entry) => (
              <button key={entry.id} type="button" className="bfilter" aria-pressed={filter === entry.id} onClick={() => setFilter(entry.id)}>
                {entry.label}
                <span className="bnum">{counts[entry.id]}</span>
              </button>
            ))}
          </nav>
        )}
        {shown.columns[0] && (
          <button type="button" className="bbtn" onClick={() => onNewSession(shown.columns[0]!.id)}>
            <PlusIcon />
            New session
          </button>
        )}
      </div>
      <div className="board-scroll">
        <div className="board-cols" style={style}>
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
                  account={accountLabel?.(card) ?? null}
                  held={held?.cardId === id}
                  drag={dragging?.cardId === id ? dragging.look : null}
                  focusToken={focus.cardId === id ? focus.token : 0}
                  onKeyDown={onKey(id)}
                  onPointerDown={onPointerDown(id)}
                  onClick={onCardClick(id)}
                />
              );
            };
            const items = others.flatMap((id, at) => (at === slotAt ? [slot, renderCard(id)] : [renderCard(id)]));
            if (slotAt === others.length) items.push(slot);
            if (dragging && column.cardIds.includes(dragging.cardId)) items.push(renderCard(dragging.cardId));
            return (
              <section key={column.id} className="bcol" data-column-id={column.id} aria-label={column.name}>
                <ColumnHeader column={column} index={index} count={others.length} tone={columnTone(settled, settled.columns[index]?.cardIds ?? [])} columns={columns} send={send} />
                <div className="bcol-body">
                  {items}
                  <button type="button" className="bghost badd" onClick={() => onNewSession(column.id)}>
                    <PlusIcon />
                    New session
                  </button>
                </div>
              </section>
            );
          })}
          {columns < MAX_COLUMNS && <AddColumn send={send} />}
        </div>
      </div>
      <div className="bsr" aria-live="assertive">{announcement}</div>
    </div>
  );
}
