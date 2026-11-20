import { useRef, useState, type KeyboardEvent } from 'react';
import { TAG_COLORS, type TagColor } from '@ide/protocol';
import './board.css';

const OPTIONS: readonly (TagColor | null)[] = [null, ...TAG_COLORS];

export const tagName = (color: TagColor | null): string => (color === null ? 'No colour' : color.charAt(0).toUpperCase() + color.slice(1));

/** The colour tag of a project or a session: "No colour", then the eight colours, one tab stop for the group. */
export function TagSwatches({ value, onPick, label, inMenu = false }: {
  /** Undefined, from a core older than the tag, is no colour. */
  value: TagColor | null | undefined;
  onPick: (color: TagColor | null) => void;
  /** Accessible name of the group, e.g. "Project colour". */
  label: string;
  /** Inside a menu the group is a plain group of menu items, and the up and down arrows belong to the menu, which treats it as one item. */
  inMenu?: boolean;
}) {
  const current = value ?? null;
  const [stop, setStop] = useState(() => Math.max(0, OPTIONS.indexOf(current)));
  const swatches = useRef<(HTMLButtonElement | null)[]>([]);

  // Moving focus never picks: a colour is chosen with Enter, Space or a click.
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = OPTIONS.length;
    const step = event.key === 'ArrowRight' || (!inMenu && event.key === 'ArrowDown') ? 1 : event.key === 'ArrowLeft' || (!inMenu && event.key === 'ArrowUp') ? -1 : 0;
    const to = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : step === 0 ? null : (index + step + count) % count;
    if (to === null) return;
    event.preventDefault();
    event.stopPropagation();
    setStop(to);
    swatches.current[to]?.focus();
  };

  return (
    <div className="tag-swatches" role={inMenu ? 'group' : 'radiogroup'} aria-label={label}>
      {OPTIONS.map((color, index) => {
        const name = tagName(color);
        return (
          <button
            key={color ?? 'none'}
            ref={(node) => { swatches.current[index] = node; }}
            type="button"
            className="tag-swatch"
            role={inMenu ? 'menuitemradio' : 'radio'}
            aria-checked={color === current}
            aria-label={name}
            data-tip={name}
            data-tag={color ?? undefined}
            tabIndex={index === stop ? 0 : -1}
            onFocus={() => setStop(index)}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={() => onPick(color)}
          >
            {color === null
              ? <svg className="tag-disc" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="6" /><path d="M2.8 11.2 11.2 2.8" /></svg>
              : <span className="tag-disc" aria-hidden="true" />}
          </button>
        );
      })}
    </div>
  );
}
