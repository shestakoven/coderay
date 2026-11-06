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

const BranchIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5.5" r="1.5" /><path d="M4.5 5v6M11.5 7c0 2.5-2 3-7 4" />
  </svg>
);

export function BoardCard({ card, account, held, drag, wantFocus, hintId, onKeyDown, onPointerDown, onClick }: {
  card: CardView;
  account: string | null;
  held: boolean;
  drag: DragLook | null;
  /** True for the one render after the board asked for focus on this card, including the render that mounts it in another column. */
  wantFocus: boolean;
  hintId: string;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onClick: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (wantFocus) ref.current?.focus();
  });

  const chip = statusChip(card);
  const branch = card.workdir?.branch ?? null;
  const meta = [<span key="engine">{card.engine === 'shell' ? 'Terminal' : card.engine}</span>];
  if (card.model) meta.push(<span key="model">{modelLabel(card.model)}</span>);
  if (account) meta.push(<span key="account" className="bcard-account" title={account}>{account}</span>);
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
      aria-describedby={hintId}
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
