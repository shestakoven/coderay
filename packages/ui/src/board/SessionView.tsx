import { useEffect, useRef, useState } from 'react';
import type { BoardClientMessage, CardView, ModelInfo } from '@ide/protocol';
import { modelLabel } from '../chat/chats';
import type { TerminalHub } from '../terminal/terminal-hub';
import { statusChip } from './board-model';
import { ENGINE_NAMES } from './NewSessionDialog';
import './board.css';

export interface SessionViewProps {
  card: CardView;
  hub: TerminalHub;
  visible: boolean;
  send: (message: BoardClientMessage) => void;
  onBack: () => void;
  /** How the session's permissions are set, such as "Permissions: CLI settings". */
  permissionLabel: string;
  /** Starts a new session in the card's column, for a stopped card that cannot be resumed. */
  onStartAgain?: () => void;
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

function stoppedReason(card: CardView): string {
  if (card.engineSessionId) return 'Resume picks up the conversation where it stopped.';
  if (card.engine === 'shell') return 'The shell has exited. Start again opens a new terminal in this column.';
  return 'This session cannot be resumed. Start again opens a new one in this column.';
}

const BackIcon = () => (
  <svg className="bico" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" /></svg>
);

const BranchIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5.5" r="1.5" /><path d="M4.5 5v6M11.5 7c0 2.5-2 3-7 4" />
  </svg>
);

export function SessionView({ card, hub, visible, send, onBack, permissionLabel, onStartAgain, models }: SessionViewProps) {
  const element = useRef<HTMLDivElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const [resuming, setResuming] = useState(false);
  const { id } = card;
  const stopped = card.status === 'stopped';
  const live = useRef({ visible, stopped, send });
  live.current = { visible, stopped, send };

  // The terminal comes back under the card's id after a resume or a reconnect, so every render offers it the host; attach is a no-op once it is there.
  useEffect(() => {
    const host = element.current;
    if (host && hub.attach(id, host) && live.current.visible && !live.current.stopped) hub.focus(id);
  });

  useEffect(() => {
    const host = element.current;
    if (!host) return;
    const observer = new ResizeObserver(() => hub.fit(id));
    observer.observe(host);
    return () => observer.disconnect();
  }, [id, hub]);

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
    send({ type: 'board.session.resume', requestId: crypto.randomUUID(), cardId: id, ...sizeOf(element.current) });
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
        <div ref={element} className="bsess-host" onMouseDown={() => hub.focus(id)} />
        {stopped && (
          <div className="bsess-stopped" role="status">
            <div className="bsess-stopped-text">
              <span className="bsess-stopped-title">Stopped</span>
              <span className="bsess-stopped-why">{stoppedReason(card)}</span>
            </div>
            {card.engineSessionId ? (
              <button ref={action} type="button" className={resuming ? 'bsess-primary is-loading' : 'bsess-primary'} aria-busy={resuming} onClick={resume}>
                <span className="bsess-label">Resume</span>
                {resuming && <span className="bspin" aria-hidden="true" />}
              </button>
            ) : (
              <button ref={action} type="button" className="bsess-primary" onClick={() => onStartAgain?.()}>
                <span className="bsess-label">Start again</span>
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
