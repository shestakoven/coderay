import { useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { MAX_CARD_TITLE, type CardView, type ModelInfo } from '@ide/protocol';
import { levelOf } from '../chat/usage';
import { compactTokens, contextPercent, contextTitle, metaItems, shownContext, statusChip, type CardContext, type MetaKind } from './board-model';
import { NameInput, type Via } from './ColumnHeader';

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

/** The context used: a 28x4 bar before the percent, filled in the chat meter's warn and high colours; the counts are in the tooltip. Without a known window, the tokens alone. */
export function ContextUse({ context }: { context: CardContext }) {
  const percent = contextPercent(context);
  if (percent === null || context.window === null) return <span className="bctx" title={contextTitle(context)}>{compactTokens(context.used)} tokens</span>;
  return (
    <span className="bctx" title={contextTitle(context)}>
      <span className={`bctx-bar ${levelOf(context.used / context.window)}`} aria-hidden="true">
        <span className="bctx-fill" style={{ width: `${percent}%` }} />
      </span>
      {percent}% context
    </span>
  );
}

const isMenuKey = (event: KeyboardEvent): boolean => event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);

export function BoardCard({ card, models, account, held, drag, wantFocus, hintId, renaming, menuOpen, onKeyDown, onPointerDown, onClick, onMenu, onRenamed }: {
  card: CardView;
  models: ModelInfo[];
  account: string | null;
  held: boolean;
  drag: DragLook | null;
  /** True for the one render after the board asked for focus on this card, including the render that mounts it in another column. */
  wantFocus: boolean;
  hintId: string;
  renaming: boolean;
  menuOpen: boolean;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onClick: () => void;
  /** Opens the card's menu under the anchor, or at the pointer for a right-click. */
  onMenu: (anchor: HTMLElement, point?: { x: number; y: number }) => void;
  /** The rename field closed: with the new title, or null when it was cancelled. */
  onRenamed: (title: string | null, via: Via) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (wantFocus) ref.current?.focus();
  });

  const chip = statusChip(card);
  const context = shownContext(card);
  const look = (kind: MetaKind, text: string, title?: string) => {
    if (kind === 'context' && context !== null) return <ContextUse key={kind} context={context} />;
    if (kind === 'branch') return <span key={kind} className="bcard-branch" title={text}><BranchIcon /><span className="bmono">{text}</span></span>;
    if (kind === 'account') return <span key={kind} className="bcard-account" title={text}>{text}</span>;
    return <span key={kind} className={kind === 'mcp' ? 'bcard-mcp' : undefined} title={title}>{text}</span>;
  };
  const meta = metaItems(card, models, account).map(({ kind, text, title }) => look(kind, text, title));

  const style: CSSProperties | undefined = drag
    ? { left: drag.left, top: drag.top, width: drag.width, transform: `translate3d(${drag.dx}px, ${drag.dy}px, 0)` }
    : undefined;
  const className = ['bcard', `s-${card.status}`, held && 'is-held', drag && 'is-dragging', menuOpen && 'has-menu'].filter(Boolean).join(' ');

  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && isMenuKey(event)) {
      event.preventDefault();
      event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      onMenu(more.current ?? event.currentTarget);
      return;
    }
    onKeyDown(event);
  };
  const contextMenu = (event: MouseEvent<HTMLDivElement>) => {
    if (renaming) return;
    event.preventDefault();
    onMenu(event.currentTarget, { x: event.clientX, y: event.clientY });
  };

  return (
    <div
      ref={ref}
      className={className}
      style={style}
      data-card-id={card.id}
      data-tag={card.color ?? undefined}
      role="button"
      tabIndex={0}
      aria-roledescription="session card"
      aria-describedby={hintId}
      onKeyDown={keyDown}
      onPointerDown={onPointerDown}
      onClick={onClick}
      onContextMenu={contextMenu}
    >
      <div className="bcard-title">
        <span className={`bdot ${card.status}`} aria-hidden="true" />
        {renaming ? (
          <NameInput
            initial={card.title}
            label="Session title"
            maxLength={MAX_CARD_TITLE}
            className="bcard-input"
            onSave={(title, via) => onRenamed(title, via)}
            onCancel={(via) => onRenamed(null, via)}
          />
        ) : (
          <span className="bcard-text">{card.title}</span>
        )}
      </div>
      {!renaming && !drag && (
        // The card's own keys (Shift+F10, F2, Delete) reach the menu without a second tab stop, so the button is for the pointer only.
        <button
          ref={more}
          type="button"
          className="bcard-more"
          tabIndex={-1}
          aria-hidden="true"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          data-menu-anchor=""
          title="More actions"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onMenu(event.currentTarget);
          }}
        >
          <svg className="bico" viewBox="0 0 16 16" aria-hidden="true"><path className="bdots" d="M3.5 8h.01M8 8h.01M12.5 8h.01" /></svg>
        </button>
      )}
      <span className={`bchip ${chip.tone}`}>{chip.text}</span>
      {card.failure && <span className="bcard-why" title={card.failure}>{card.failure}</span>}
      <div className="bcard-meta">
        <div className="bcard-meta-row">{meta}</div>
      </div>
    </div>
  );
}
