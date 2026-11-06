import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

export interface SplitterProps {
  orientation: 'vertical' | 'horizontal';
  /** The size of the pane the splitter resizes, in px. */
  value: number;
  min: number;
  max: number;
  onChange: (px: number) => void;
  label: string;
  /** Which side of the splitter that pane is on: one after it (right of a vertical splitter, below a horizontal one) grows as the splitter moves left or up. */
  pane?: 'before' | 'after';
  /** A pointer drag starts: the moves that follow go to onChange as they come. */
  onDragStart?: () => void;
  /** The drag ends, with the size it reached, or null when there is none to keep: the pointer never moved, or the splitter went mid-drag. */
  onDragEnd?: (px: number | null) => void;
}

const STEP = 16;
const BIG_STEP = 64;

const clamp = (value: number, min: number, max: number): number => Math.round(Math.min(Math.max(value, min), Math.max(min, max)));

export function Splitter({ orientation, value, min, max, onChange, label, pane = 'before', onDragStart, onDragEnd }: SplitterProps) {
  const drag = useRef<{ pointer: number; from: number; value: number; last: number | null } | null>(null);
  const [dragging, setDragging] = useState(false);
  const vertical = orientation === 'vertical';
  const sign = pane === 'after' ? -1 : 1;
  const end = useRef(onDragEnd);
  end.current = onDragEnd;

  // A splitter that goes while the pointer is still down gets no release: the drag ends here.
  useEffect(() => () => {
    if (drag.current === null) return;
    drag.current = null;
    end.current?.(null);
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const back = vertical ? 'ArrowLeft' : 'ArrowUp';
    const forth = vertical ? 'ArrowRight' : 'ArrowDown';
    const step = event.shiftKey ? BIG_STEP : STEP;
    let next: number | null = null;
    if (event.key === back) next = value - step * sign;
    else if (event.key === forth) next = value + step * sign;
    else if (event.key === 'Home') next = min;
    else if (event.key === 'End') next = max;
    if (next === null) return;
    event.preventDefault();
    onChange(clamp(next, min, max));
  };

  const at = (event: PointerEvent<HTMLDivElement>): number => (vertical ? event.clientX : event.clientY);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    drag.current = { pointer: event.pointerId, from: at(event), value, last: null };
    setDragging(true);
    onDragStart?.();
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId) return;
    current.last = clamp(current.value + (at(event) - current.from) * sign, min, max);
    onChange(current.last);
  };

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current?.pointer !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    onDragEnd?.(current.last);
  };

  return (
    <div
      role="separator"
      className={`ssplit ${orientation}${dragging ? ' is-dragging' : ''}`}
      aria-orientation={orientation}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-label={label}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onLostPointerCapture={onPointerEnd}
    />
  );
}
