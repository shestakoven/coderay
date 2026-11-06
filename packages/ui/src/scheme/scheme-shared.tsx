import { useEffect, useState } from 'react';
import type { CardView, ClientMessage } from '@ide/protocol';
import { splitPath } from './plan-scheme-model';
import { PART_SIZE, type LaidOut } from './scheme-layout';

// An answer the core never confirms frees the bar again after this long; so does a resume that never brings the session back.
export const ANSWER_WAIT_MS = 15_000;
const RESUME_WAIT_MS = 10_000;
// The canvas reaches this far into the padding on each side of the scroll area (scheme.css, .scanvas-frame).
export const FRAME_BLEED = 8;
// A resize lays the scheme out again once it has settled for this long.
export const REFIT_MS = 150;
export const NOT_CONNECTED = 'Not connected to the CodeRay core.';
export const NO_ANSWER = 'The CodeRay core did not answer.';

export const files = (count: number): string => `${count} ${count === 1 ? 'file' : 'files'}`;


export function clock(at: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return date.toDateString() === new Date().toDateString() ? time : `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

/** The parts in a two-column grid with no links: what shows if the layout cannot be computed, so the plan can still be read and answered. */
export function gridOf(paths: string[]): LaidOut {
  const step = { x: PART_SIZE.width + 48, y: PART_SIZE.height + 48 };
  const rows = Math.ceil(paths.length / 2);
  return {
    parts: paths.map((path, index) => ({ path, x: 12 + (index % 2) * step.x, y: 12 + Math.floor(index / 2) * step.y })),
    links: [],
    width: 24 + Math.min(paths.length, 2) * step.x - 48,
    height: 24 + rows * step.y - 48,
    partWidth: PART_SIZE.width,
  };
}

export const CheckIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7" /></svg>
);


export const WarnIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5 14 13H2z" /><path d="M8 6.5v3M8 11.5h.01" /></svg>
);


export const Path = ({ path }: { path: string }) => {
  const { dir, file } = splitPath(path);
  return (
    <span className="spath">
      <span className="spath-dir">{dir}</span>
      <span className="spath-file">{file}</span>
    </span>
  );
};


/** Resumes a stopped card so its plan or review can be answered: waits for the session to run again, or gives up after a while. */
export function useResume(card: CardView, send: (message: ClientMessage) => boolean, onResume?: () => void) {
  const [resuming, setResuming] = useState(false);
  useEffect(() => {
    setResuming(false);
  }, [card.status]);
  useEffect(() => {
    if (!resuming) return;
    const timer = setTimeout(() => setResuming(false), RESUME_WAIT_MS);
    return () => clearTimeout(timer);
  }, [resuming]);
  const resume = () => {
    if (resuming) return;
    setResuming(true);
    if (onResume) onResume();
    else send({ type: 'board.session.resume', requestId: crypto.randomUUID(), cardId: card.id, cols: 80, rows: 24 });
  };
  return { resuming, resume };
}
