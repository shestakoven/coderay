import { useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import type { CardView } from '@ide/protocol';
import { modelLabel } from '../chat/chats';
import { statusChip } from './board-model';

/** Where a card being dragged by the pointer sits: its box when the drag began, and how far the pointer has moved since. */
export interface DragLook {
  left: number;
  top: number;
  width: number;
  dx: number;
  dy: number;
}

const engineLabel = (card: CardView): string => {
  const engine = card.engine === 'shell' ? 'Terminal' : card.engine;
  return card.model ? `${engine} · ${modelLabel(card.model)}` : engine;
};

const BranchIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5.5" r="1.5" /><path d="M4.5 5v6M11.5 7c0 2.5-2 3-7 4" />
  </svg>
);

export function BoardCard({ card, account, held, drag, focusToken, onKeyDown, onPointerDown, onClick }: {
  card: CardView;
  account: string | null;
  held: boolean;
  drag: DragLook | null;
  /** Grows each time the board wants focus on this card; it focuses on a change and when it mounts with one, as after moving to another column. */
  focusToken: number;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onClick: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (focusToken > 0) ref.current?.focus();
  }, [focusToken]);

  const chip = statusChip(card);
  const branch = card.workdir?.branch ?? null;
  const meta = [<span key="engine">{engineLabel(card)}</span>];
  if (account) meta.push(<span key="account" className="bcard-account">{account}</span>);
  if (branch) meta.push(<span key="branch" className="bcard-branch" title={branch}><BranchIcon /><span className="bmono">{branch}</span></span>);

  const style: CSSProperties | undefined = drag
    ? { left: drag.left, top: drag.top, width: drag.width, transform: `translate3d(${drag.dx}px, ${drag.dy}px, 0)` }
    : undefined;
  const className = ['bcard', `s-${chip.tone}`, held && 'is-held', drag && 'is-dragging'].filter(Boolean).join(' ');

  return (
    <div
      ref={ref}
      className={className}
      style={style}
      data-card-id={card.id}
      role="button"
      tabIndex={0}
      aria-roledescription="session card"
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onClick={onClick}
    >
      <div className="bcard-title">
        <span className={`bdot ${chip.tone}`} aria-hidden="true" />
        <span className="bcard-text">{card.title}</span>
      </div>
      <span className={`bchip ${chip.tone}`}>{chip.text}</span>
      <div className="bcard-meta">
        {meta.flatMap((part, index) => (index === 0 ? [part] : [<span key={`sep${index}`} className="bsep" aria-hidden="true">·</span>, part]))}
      </div>
    </div>
  );
}
