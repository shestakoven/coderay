import type { KeyboardEvent, Ref } from 'react';
import { splitPath } from './plan-scheme-model';

export type PartKind = 'read' | 'change' | 'new' | 'missing' | 'plain' | 'off' | 'skip' | 'unreported' | 'more';

export interface SchemePartProps {
  path: string;
  line: string;
  kind: PartKind;
  /** What the part shows in place of the path's directory and file, for a part that stands for several files. */
  name?: { dir: string; file: string };
  pin?: number;
  selected?: boolean;
  onSelect?: () => void;
  /** Enter or a double click opens what the part stands for, where a click only selects it. */
  onOpen?: () => void;
  ariaLabel: string;
  /** The id of what selecting the part opens: the part is then a disclosure of it. */
  controls?: string;
  /** The whole status line, for a line the part has to cut short. */
  title?: string;
  ref?: Ref<HTMLButtonElement>;
}

// A line "<words> → <path>" keeps its words and cuts the path at its start, so the file name stays.
const ARROW = ' → ';

/** Text with its added and removed line counts ("+13", "−3") marked, so a kind can colour them. */
export function Numbers({ text }: { text: string }) {
  return (
    <>
      {text.split(/([+−]\d+)/).map((piece, index) => {
        if (index % 2 === 0) return piece;
        return <span key={index} className={piece.startsWith('+') ? 'n-add' : 'n-del'}>{piece}</span>;
      })}
    </>
  );
}

/** One file of a scheme: its directory dimmed, its name bright, one status line; the kind sets the border and the tint. */
export function SchemePart({ path, line, kind, name, pin, selected = false, onSelect, onOpen, ariaLabel, controls, title, ref }: SchemePartProps) {
  const { dir, file } = name ?? splitPath(path);
  const classes = ['spart', kind, onSelect ? 'is-active' : '', selected ? 'is-selected' : ''].filter(Boolean).join(' ');
  const arrow = line.indexOf(ARROW);
  const state = !onSelect ? { tabIndex: -1, 'aria-disabled': true }
    : controls !== undefined ? { 'aria-expanded': selected, 'aria-controls': selected ? controls : undefined }
      : { 'aria-pressed': selected };
  const onKeyDown = onOpen && ((event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    onOpen();
  });
  return (
    <button
      ref={ref}
      type="button"
      className={classes}
      aria-label={pin === undefined ? ariaLabel : `${ariaLabel}, note ${pin}`}
      title={title}
      onClick={onSelect}
      onDoubleClick={onOpen}
      onKeyDown={onKeyDown}
      {...state}
    >
      <span className="spart-dir"><bdi>{dir}</bdi></span>
      <span className="spart-file">{file}</span>
      {arrow === -1 ? (
        <span className="spart-line"><Numbers text={line} /></span>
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
