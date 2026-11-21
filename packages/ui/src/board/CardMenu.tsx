import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { CardView, TagColor } from '@ide/protocol';
import { useDismiss } from '../project/use-dismiss';
import { isLive } from './board-model';
import { TagSwatches } from './TagSwatches';
import './board.css';

export type MenuClose = 'escape' | 'outside' | 'pick' | 'tab';

// The colour row is one stop, the swatch that holds its tab stop.
const MENU_ITEM = '[role="menuitem"]:not(:disabled), [role="menuitemradio"][tabindex="0"]';
const EDGE = 8;
const GAP = 4;

/** Where the menu sits: under its anchor, right edges aligned, or at the pointer; flipped and clamped to stay inside the window. */
export function placeMenu(anchor: DOMRect, menu: { width: number; height: number }, point: { x: number; y: number } | undefined): CSSProperties {
  const width = window.innerWidth;
  const height = window.innerHeight;
  let left: number;
  let top: number;
  let fromRight: boolean;
  let above: boolean;
  if (point) {
    fromRight = point.x + menu.width > width - EDGE;
    above = point.y + menu.height > height - EDGE;
    left = fromRight ? point.x - menu.width : point.x;
    top = above ? point.y - menu.height : point.y;
  } else {
    fromRight = anchor.right - menu.width >= EDGE;
    above = anchor.bottom + GAP + menu.height > height - EDGE && anchor.top - GAP - menu.height >= EDGE;
    left = fromRight ? anchor.right - menu.width : anchor.left;
    top = above ? anchor.top - GAP - menu.height : anchor.bottom + GAP;
  }
  left = Math.max(EDGE, Math.min(left, width - menu.width - EDGE));
  top = Math.max(EDGE, Math.min(top, height - menu.height - EDGE));
  return { left, top, transformOrigin: `${above ? 'bottom' : 'top'} ${fromRight ? 'right' : 'left'}` };
}

/** A card's actions, from its … button, a right-click or Shift+F10: arrows, Home and End move, a first letter jumps, Escape or Tab closes. */
export function CardMenu({ card, anchor, point, onRename, onRestart, onStop, onSwitchAccount, onColor, onDelete, onClose }: {
  card: CardView;
  anchor: HTMLElement;
  /** Opens at the pointer, for a right-click; without it the menu hangs under the anchor. */
  point?: { x: number; y: number };
  onRename: () => void;
  onRestart: () => void;
  onStop: () => void;
  onSwitchAccount?: () => void;
  onColor: (color: TagColor | null) => void;
  onDelete: () => void;
  onClose: (reason: MenuClose) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  useDismiss(ref, onClose);

  // Layout size, not the box: the open animation starts the menu scaled down.
  const placeAtAnchor = (): void => {
    const menu = ref.current;
    if (menu) setPlace(placeMenu(anchor.getBoundingClientRect(), { width: menu.offsetWidth, height: menu.offsetHeight }, point));
  };
  useLayoutEffect(placeAtAnchor, [anchor, point]);

  useEffect(() => {
    first.current?.focus({ preventScroll: true });
  }, []);

  // A scroll that carries the anchor along moves the menu with it, until the anchor leaves the window; a menu opened at a point closes.
  // Other scrollers, such as a terminal printing output, leave it alone.
  const follow = useRef(placeAtAnchor);
  follow.current = placeAtAnchor;
  useEffect(() => {
    const away = () => onClose('outside');
    const scrolled = (event: Event) => {
      if (!(event.target instanceof Node) || !event.target.contains(anchor)) return;
      const box = anchor.getBoundingClientRect();
      if (point || box.bottom < 0 || box.right < 0 || box.top > window.innerHeight || box.left > window.innerWidth) away();
      else follow.current();
    };
    window.addEventListener('resize', away);
    window.addEventListener('blur', away);
    document.addEventListener('scroll', scrolled, true);
    return () => {
      window.removeEventListener('resize', away);
      window.removeEventListener('blur', away);
      document.removeEventListener('scroll', scrolled, true);
    };
  }, [onClose, anchor, point]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(ref.current?.querySelectorAll<HTMLElement>(MENU_ITEM) ?? [])];
    if (items.length === 0) return;
    if (event.key === 'Tab') {
      event.preventDefault();
      onClose('tab');
      return;
    }
    const at = items.indexOf(document.activeElement as HTMLElement);
    let to: number | undefined = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[event.key];
    if (to === undefined && /^[a-z]$/i.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const letter = event.key.toLowerCase();
      // From the item after the focused one, wrapping: a letter shared by two items takes turns.
      to = items.map((_, step) => (at + 1 + step) % items.length).find((index) => items[index]!.dataset.label?.toLowerCase().startsWith(letter));
      if (to === undefined) return;
    }
    if (to === undefined) return;
    event.preventDefault();
    items[(to + items.length) % items.length]?.focus();
  };

  const pick = (action: () => void) => () => {
    onClose('pick');
    action();
  };

  // Placed before the first paint; it stays visible meanwhile, as a hidden item cannot take the focus.
  const style: CSSProperties = place ?? { left: 0, top: 0 };
  return (
    <div className="bmenu bcard-menu" role="menu" aria-label={`${card.title} actions`} ref={ref} style={style} onKeyDown={onKeyDown}>
      <button ref={first} type="button" className="bmenu-item" role="menuitem" data-label="Rename" onClick={pick(onRename)}>
        Rename<kbd className="bmenu-key">F2</kbd>
      </button>
      {onSwitchAccount && (
        <button type="button" className="bmenu-item" role="menuitem" data-label="Switch account" onClick={pick(onSwitchAccount)}>Switch account…</button>
      )}
      {isLive(card) && (
        <>
          <button type="button" className="bmenu-item" role="menuitem" data-label="Restart" onClick={pick(onRestart)}>Restart</button>
          <button type="button" className="bmenu-item" role="menuitem" data-label="Stop" onClick={pick(onStop)}>Stop</button>
        </>
      )}
      <div className="bmenu-sep" role="separator" />
      <TagSwatches value={card.color ?? null} label="Session colour" inMenu onPick={(color) => { onClose('pick'); onColor(color); }} />
      <div className="bmenu-sep" role="separator" />
      <button type="button" className="bmenu-item danger" role="menuitem" data-label="Delete" onClick={pick(onDelete)}>
        Delete<kbd className="bmenu-key">⌫</kbd>
      </button>
    </div>
  );
}
