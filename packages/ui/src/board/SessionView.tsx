import { useEffect, useRef, useState } from 'react';
import type { BoardClientMessage, CardView, ModelInfo } from '@ide/protocol';
import { modelLabel } from '../chat/chats';
import type { TerminalHub, TerminalTab } from '../terminal/terminal-hub';
import { ENGINE_NAMES, statusChip } from './board-model';
import './board.css';

export interface SessionViewProps {
  card: CardView;
  hub: TerminalHub;
  visible: boolean;
  send: (message: BoardClientMessage) => void;
  onBack: () => void;
  /** How the session's permissions are set, such as "Permissions: CLI settings". */
  permissionLabel: string;
  /** The hub's tab for the card's terminal (its id is the card id); a new tab, as after a resume or a reconnect, is attached again. */
  tab?: TerminalTab | null;
  /** Starts a new session in the card's column, for a stopped card that cannot be resumed; without it the button is disabled. */
  onStartAgain?: () => void;
  /** The latest board.error; the one answering this view's resume ends its wait and shows in the stopped bar. */
  error?: { requestId: string | null; message: string } | null;
  /** The model catalog, so the header names the model; without it the model shows as its id. */
  models?: ModelInfo[];
}

// About one cell of the hub's xterm (12.5px mono, 1.25 line height): the size a resumed session starts at, until its first fit.
const CELL_WIDTH = 7.6;
const CELL_HEIGHT = 16;
// A resume the core never answers frees its button again after this long.
const RESUME_WAIT_MS = 10_000;

function sizeOf(host: HTMLElement | null): { cols: number; rows: number } {
  const width = host?.clientWidth ?? 0;
  const height = host?.clientHeight ?? 0;
  if (!(width > 0 && height > 0)) return { cols: 80, rows: 24 };
  return { cols: Math.max(20, Math.floor(width / CELL_WIDTH)), rows: Math.max(5, Math.floor(height / CELL_HEIGHT)) };
}

function stoppedReason(card: CardView, resumable: boolean, canStartAgain: boolean): string {
  if (resumable) return 'Resume picks up the conversation where it stopped.';
  const again = canStartAgain ? ' Start again opens a new one in this column.' : '';
  if (card.engine === 'shell') return `The shell has exited.${again}`;
  return `This session cannot be resumed.${again}`;
}

const BackIcon = () => (
  <svg className="bico" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" /></svg>
);

const BranchIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5.5" r="1.5" /><path d="M4.5 5v6M11.5 7c0 2.5-2 3-7 4" />
  </svg>
);

export function SessionView({ card, hub, visible, send, onBack, permissionLabel, tab, onStartAgain, error, models }: SessionViewProps) {
  const element = useRef<HTMLDivElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  // The request id of the resume waiting for the core, and why the last one failed.
  const [resuming, setResuming] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const resumable = card.resumable ?? card.engineSessionId !== null;
  const { id } = card;
  const stopped = card.status === 'stopped';
  const live = useRef({ visible, stopped, send });
  live.current = { visible, stopped, send };

  useEffect(() => {
    const host = element.current;
    if (host && hub.attach(id, host) && live.current.visible && !live.current.stopped) hub.focus(id);
  }, [id, tab, hub]);

  useEffect(() => {
    const host = element.current;
    if (!host) return;
    const observer = new ResizeObserver(() => hub.fit(id));
    observer.observe(host);
    return () => observer.disconnect();
  }, [id, hub]);

  // The stopped bar takes rows from the terminal and gives them back on resume.
  useEffect(() => {
    hub.fit(id);
  }, [stopped, id, hub]);

  // On open the next step takes focus: the terminal, or the Resume / Start again button of a stopped card. A card that stops while shown keeps
  // the focus where it is, so typing that runs past the exit cannot press the button.
  useEffect(() => {
    if (!visible) return;
    const timer = setTimeout(() => {
      hub.fit(id);
      if (live.current.stopped) action.current?.focus();
      else hub.focus(id);
    }, 0);
    return () => clearTimeout(timer);
  }, [visible, id, hub]);

  useEffect(() => {
    if (visible && card.status === 'unread') live.current.send({ type: 'board.card.seen', cardId: id });
  }, [visible, id, card.status]);

  useEffect(() => {
    setResuming(null);
    setFailure(null);
  }, [card.status, id]);

  useEffect(() => {
    if (resuming === null || !error || error.requestId !== resuming) return;
    setResuming(null);
    setFailure(error.message);
  }, [error, resuming]);

  useEffect(() => {
    if (resuming === null) return;
    const timer = setTimeout(() => setResuming(null), RESUME_WAIT_MS);
    return () => clearTimeout(timer);
  }, [resuming]);

  const resume = () => {
    if (resuming !== null) return;
    const requestId = crypto.randomUUID();
    setResuming(requestId);
    setFailure(null);
    send({ type: 'board.session.resume', requestId, cardId: id, ...sizeOf(element.current) });
  };

  const chip = statusChip(card);
  const branch = card.workdir?.branch ?? null;
  const engine = ENGINE_NAMES[card.engine];

  return (
    <div className="bsess">
      <header className="bsess-head">
        <button type="button" className="bsess-back" onClick={onBack}>
          <BackIcon />
          Board
        </button>
        <span className="bsess-slash" aria-hidden="true">/</span>
        <h2 className="bsess-title" title={card.title}>{card.title}</h2>
        <span className={`bchip ${chip.tone} bsess-chip`} role="status">
          <span className={`bdot ${chip.tone}`} aria-hidden="true" />
          {chip.text}
        </span>
        <div className="bsess-meta">
          <span>{card.model ? `${engine} · ${modelLabel(card.model, models)}` : engine}</span>
          <span>{permissionLabel}</span>
          {branch && (
            <span className="bsess-branch" title={branch}>
              <BranchIcon />
              <span className="bmono">{branch}</span>
            </span>
          )}
        </div>
      </header>
      <section className={stopped ? 'bsess-term is-stopped' : 'bsess-term'} aria-label="Terminal">
        <div className="bsess-screen">
          <div key={id} ref={element} className="bsess-host" onMouseDown={() => hub.focus(id)} />
        </div>
        {stopped && (
          <div className="bsess-stopped">
            <div className="bsess-stopped-text">
              <span className="bsess-stopped-title">Stopped</span>
              {failure ? (
                <span className="bsess-stopped-why is-error" role="alert">{failure}</span>
              ) : (
                <span className="bsess-stopped-why">{stoppedReason(card, resumable, onStartAgain !== undefined)}</span>
              )}
            </div>
            {resumable ? (
              <button
                ref={action}
                type="button"
                className={resuming ? 'bsess-primary is-loading' : 'bsess-primary'}
                aria-label="Resume"
                aria-busy={resuming !== null}
                onClick={resume}
              >
                <span className="bsess-label">Resume</span>
                {resuming && <span className="bspin" aria-hidden="true" />}
              </button>
            ) : (
              <button ref={action} type="button" className="bsess-primary" disabled={!onStartAgain} onClick={() => onStartAgain?.()}>
                <span className="bsess-label">Start again</span>
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
