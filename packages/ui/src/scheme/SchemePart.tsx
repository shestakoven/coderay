import type { Ref } from 'react';
import { splitPath } from './plan-scheme-model';

export type PartKind = 'read' | 'change' | 'new' | 'missing' | 'plain' | 'off' | 'skip' | 'unreported' | 'more';

export interface SchemePartProps {
  path: string;
  line: string;
  kind: PartKind;
  pin?: number;
  selected?: boolean;
  onSelect?: () => void;
  ariaLabel: string;
  /** The id of what selecting the part opens: the part is then a disclosure of it. */
  controls?: string;
  /** The whole status line, for a line the part has to cut short. */
  title?: string;
  ref?: Ref<HTMLButtonElement>;
}

// A line "<words> → <path>" keeps its words and cuts the path at its start, so the file name stays.
const ARROW = ' → ';

/** One file of a scheme: its directory dimmed, its name bright, one status line; the kind sets the border and the tint. */
export function SchemePart({ path, line, kind, pin, selected = false, onSelect, ariaLabel, controls, title, ref }: SchemePartProps) {
  const { dir, file } = splitPath(path);
  const classes = ['spart', kind, onSelect ? 'is-active' : '', selected ? 'is-selected' : ''].filter(Boolean).join(' ');
  const arrow = line.indexOf(ARROW);
  const state = !onSelect ? { tabIndex: -1, 'aria-disabled': true }
    : controls !== undefined ? { 'aria-expanded': selected, 'aria-controls': selected ? controls : undefined }
      : { 'aria-pressed': selected };
  return (
    <button
      ref={ref}
      type="button"
      className={classes}
      aria-label={pin === undefined ? ariaLabel : `${ariaLabel}, note ${pin}`}
      title={title}
      onClick={onSelect}
      {...state}
    >
      <span className="spart-dir"><bdi>{dir}</bdi></span>
      <span className="spart-file">{file}</span>
      {arrow === -1 ? (
        <span className="spart-line">{line}</span>
      ) : (
        <span className="spart-line has-tail">
          <span className="spart-head">{line.slice(0, arrow + ARROW.length)}</span>
          <span className="spart-tail"><bdi>{line.slice(arrow + ARROW.length)}</bdi></span>
        </span>
      )}
      {pin !== undefined && <span className="spart-pin" role="img" aria-label={`Note ${pin}`}>{pin}</span>}
    </button>
  );
}
