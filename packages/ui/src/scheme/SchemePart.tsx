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
  /** The whole status line, for a line the part has to cut short. */
  title?: string;
  ref?: Ref<HTMLButtonElement>;
}

/** One file of a scheme: its directory dimmed, its name bright, one status line; the kind sets the border and the tint. */
export function SchemePart({ path, line, kind, pin, selected = false, onSelect, ariaLabel, title, ref }: SchemePartProps) {
  const { dir, file } = splitPath(path);
  const classes = ['spart', kind, onSelect ? 'is-active' : '', selected ? 'is-selected' : ''].filter(Boolean).join(' ');
  return (
    <button
      ref={ref}
      type="button"
      className={classes}
      aria-label={pin === undefined ? ariaLabel : `${ariaLabel}, note ${pin}`}
      aria-pressed={onSelect ? selected : undefined}
      title={title}
      onClick={onSelect}
    >
      <span className="spart-dir"><bdi>{dir}</bdi></span>
      <span className="spart-file">{file}</span>
      <span className="spart-line">{line}</span>
      {pin !== undefined && <span className="spart-pin" role="img" aria-label={`Note ${pin}`}>{pin}</span>}
    </button>
  );
}
