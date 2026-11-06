import { useEffect, useRef, useState } from 'react';
import { MAX_CARD_TITLE, type BoardClientMessage, type CardView, type ModelInfo } from '@ide/protocol';
import { modelLabel } from '../chat/chats';
import type { TerminalHub, TerminalTab } from '../terminal/terminal-hub';
import { CardMenu, type MenuClose } from './CardMenu';
import { NameInput, type Via } from './ColumnHeader';
import { ConfirmDialog } from './ConfirmDialog';
import { deleteQuestion, ENGINE_NAMES, isLive, statusChip } from './board-model';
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
  /** The latest board.error; the one answering this view's resume or restart ends its wait and shows in the stopped bar. */
  error?: { requestId: string | null; message: string } | null;
  /** The model catalog, so the header names the model; without it the model shows as its id. */
  models?: ModelInfo[];
}

// About one cell of the hub's xterm (12.5px mono, 1.25 line height): the size a resumed session starts at, until its first fit.
const CELL_WIDTH = 7.6;
const CELL_HEIGHT = 16;
// A resume or restart the core never answers frees its button again after this long.
const RESUME_WAIT_MS = 10_000;

function sizeOf(host: HTMLElement | null): { cols: number; rows: number } {
  const width = host?.clientWidth ?? 0;
  const height = host?.clientHeight ?? 0;
  if (!(width > 0 && height > 0)) return { cols: 80, rows: 24 };
  return { cols: Math.max(20, Math.floor(width / CELL_WIDTH)), rows: Math.max(5, Math.floor(height / CELL_HEIGHT)) };
}

function stoppedReason(card: CardView, resumable: boolean): string {
  if (card.status === 'failed') return card.failure ?? 'It exited right after it started.';
  if (resumable) return 'Resume picks up the conversation where it stopped.';
  if (card.engine === 'shell') return 'The shell has exited. Start again opens a new one in this card.';
  return 'This session cannot be resumed. Start again starts a new one in this card.';
}

const BackIcon = () => (
  <svg className="bico" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" /></svg>
);

const ChevronIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5" /></svg>
);

const BranchIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5.5" r="1.5" /><path d="M4.5 5v6M11.5 7c0 2.5-2 3-7 4" />
  </svg>
);

export function SessionView({ card, hub, visible, send, onBack, permissionLabel, tab, error, models }: SessionViewProps) {
  const element = useRef<HTMLDivElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const titleButton = useRef<HTMLButtonElement>(null);
  // The request id of the resume or restart waiting for the core, and why the last one failed.
  const [resuming, setResuming] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; point: { x: number; y: number } } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const refocusTitle = useRef(false);
  const [confirming, setConfirming] = useState(false);
  const resumable = card.resumable ?? card.engineSessionId !== null;
  const { id } = card;
  const stopped = !isLive(card);
  const live = useRef({ visible, stopped, send });
  live.current = { visible, stopped, send };
  // How many times the terminal has been attached, and the count when Resume or Start again was pressed: the session it starts takes the
  // focus once its new terminal is attached and the card runs, whichever comes first.
  const attaches = useRef(0);
  const focusAfter = useRef<number | null>(null);

  useEffect(() => {
    const host = element.current;
    if (!host || !hub.attach(id, host)) return;
    attaches.current += 1;
    if (live.current.visible && !live.current.stopped) {
      focusAfter.current = null;
      hub.focus(id);
    }
  }, [id, tab, hub]);

  useEffect(() => {
    if (!visible || stopped || focusAfter.current === null || attaches.current <= focusAfter.current) return;
    focusAfter.current = null;
    hub.focus(id);
  }, [visible, stopped, tab, id, hub]);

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

  const relaunch = (type: 'board.session.resume' | 'board.session.restart') => () => {
    if (resuming !== null) return;
    const requestId = crypto.randomUUID();
    setResuming(requestId);
    setFailure(null);
    focusAfter.current = attaches.current;
    send({ type, requestId, cardId: id, ...sizeOf(element.current) });
  };

  useEffect(() => {
    if (renaming || !refocusTitle.current) return;
    refocusTitle.current = false;
    titleButton.current?.focus();
  }, [renaming]);

  const closeMenu = (reason: MenuClose) => {
    setMenu(null);
    if (reason === 'escape' || reason === 'tab') titleButton.current?.focus();
  };

  const renamed = (title: string | null, via: Via) => {
    if (title !== null && title !== card.title) send({ type: 'board.card.rename', cardId: id, title });
    refocusTitle.current = via === 'key';
    setRenaming(false);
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
        {renaming ? (
          <NameInput initial={card.title} label="Session title" maxLength={MAX_CARD_TITLE} className="bsess-input" onSave={renamed} onCancel={(via) => renamed(null, via)} />
        ) : (
          <h2 className="bsess-title">
            <button
              ref={titleButton}
              type="button"
              className="bsess-title-btn"
              title={card.title}
              aria-haspopup="menu"
              aria-expanded={menu !== null}
              data-menu-anchor=""
              onClick={(event) => {
                const anchor = event.currentTarget;
                const box = anchor.getBoundingClientRect();
                setMenu(menu ? null : { anchor, point: { x: box.left, y: box.bottom + 4 } });
              }}
            >
              <span className="bsess-title-text">{card.title}</span>
              <ChevronIcon />
            </button>
          </h2>
        )}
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
              <span className="bsess-stopped-title">{card.status === 'failed' ? 'Failed to start' : 'Stopped'}</span>
              {failure ? (
                <span className="bsess-stopped-why is-error" role="alert">{failure}</span>
              ) : (
                <span className={card.status === 'failed' ? 'bsess-stopped-why is-error' : 'bsess-stopped-why'} title={card.failure ?? undefined}>
                  {stoppedReason(card, resumable)}
                </span>
              )}
            </div>
            {resumable ? (
              <button
                ref={action}
                type="button"
                className={resuming ? 'bsess-primary is-loading' : 'bsess-primary'}
                aria-label="Resume"
                aria-busy={resuming !== null}
                onClick={relaunch('board.session.resume')}
              >
                <span className="bsess-label">Resume</span>
                {resuming && <span className="bspin" aria-hidden="true" />}
              </button>
            ) : (
              <button
                ref={action}
                type="button"
                className={resuming ? 'bsess-primary is-loading' : 'bsess-primary'}
                aria-label="Start again"
                aria-busy={resuming !== null}
                onClick={relaunch('board.session.restart')}
              >
                <span className="bsess-label">Start again</span>
                {resuming && <span className="bspin" aria-hidden="true" />}
              </button>
            )}
          </div>
        )}
      </section>
      {menu && (
        <CardMenu
          card={card}
          anchor={menu.anchor}
          point={menu.point}
          onRename={() => setRenaming(true)}
          onStop={() => {
            send({ type: 'board.session.stop', cardId: id });
            titleButton.current?.focus();
          }}
          onDelete={() => setConfirming(true)}
          onClose={closeMenu}
        />
      )}
      {confirming && (
        <ConfirmDialog
          {...deleteQuestion(card)}
          confirm="Delete"
          danger
          onConfirm={() => {
            setConfirming(false);
            send({ type: 'board.card.delete', cardId: id });
          }}
          onCancel={() => {
            setConfirming(false);
            titleButton.current?.focus();
          }}
        />
      )}
    </div>
  );
}
