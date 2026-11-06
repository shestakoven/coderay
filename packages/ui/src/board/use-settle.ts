import { useLayoutEffect, useRef, type RefObject } from 'react';

interface Spot {
  x: number;
  y: number;
}

/**
 * Cards settle into a new slot (DESIGN.md § Motion): after each render, every [data-card-id] under `root` that moved is put back where it was
 * with a transform and then eased to its new place. Positions are relative to `root`, so scrolling the board is not a move.
 * While `paused` (a pointer drag) positions are only recorded, so the dropped card settles from where the pointer left it.
 */
export function useSettle(root: RefObject<HTMLElement | null>, paused: boolean): void {
  const last = useRef(new Map<string, Spot>());
  useLayoutEffect(() => {
    const element = root.current;
    // Without a layout engine (the UI tests) there is nothing to measure.
    if (!element || typeof element.querySelectorAll !== 'function') return;
    const origin = element.getBoundingClientRect();
    const still = paused || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const next = new Map<string, Spot>();
    const moved: { card: HTMLElement; dx: number; dy: number }[] = [];
    for (const card of element.querySelectorAll<HTMLElement>('[data-card-id]')) {
      const id = card.dataset.cardId ?? '';
      const before = last.current.get(id);
      // A card still settling is measured mid-transform; it keeps the place it is heading to.
      if (before && card.style.transition !== '') {
        next.set(id, before);
        continue;
      }
      const rect = card.getBoundingClientRect();
      const spot = { x: rect.left - origin.left, y: rect.top - origin.top };
      next.set(id, spot);
      if (!before || still) continue;
      const dx = before.x - spot.x;
      const dy = before.y - spot.y;
      if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) moved.push({ card, dx, dy });
    }
    last.current = next;
    if (moved.length === 0) return;
    for (const { card, dx, dy } of moved) {
      card.style.transition = 'none';
      card.style.transform = `translate(${dx}px, ${dy}px)`;
    }
    void element.offsetWidth;
    for (const { card } of moved) {
      card.style.transition = 'transform var(--dur-normal) var(--ease-out)';
      card.style.transform = '';
      card.addEventListener('transitionend', () => { card.style.transition = ''; }, { once: true });
    }
  });
}
