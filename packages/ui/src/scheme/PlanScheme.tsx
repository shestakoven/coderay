import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { MAX_NOTE, MAX_TYPED, type CardPlanView, type CardView, type ClientMessage, type PlanNote, type PlanPartView } from '@ide/protocol';
import { isLive } from '../board/board-model';
import { answerLimit, COUNT_FROM, countLine, noteList, notesLength, splitPath, statusLine, type ListedNote } from './plan-scheme-model';
import { SchemeCanvas, type LinkTone } from './SchemeCanvas';
import { layoutScheme, PART_SIZE, type LaidOut } from './scheme-layout';
import type { SchemeResult } from './SchemePane';
import { SchemePart } from './SchemePart';

export interface PlanSchemeProps {
  card: CardView;
  plan: CardPlanView;
  send: (message: ClientMessage) => boolean;
  results: ReadonlyMap<string, SchemeResult>;
  drafts: PlanNote[];
  onDrafts: (notes: PlanNote[]) => void;
  /** Hands the keyboard back to the work once the plan is answered from the pane. */
  onDone: () => void;
  /** Resumes a stopped card; without it the pane asks the core itself. */
  onResume?: () => void;
}

type AnswerKind = 'approve' | 'notes';

interface Answering {
  /** null when it could not be sent. */
  requestId: string | null;
  kind: AnswerKind;
  /** The core has not answered it in time. */
  unanswered: boolean;
}

// An answer the core never confirms frees the bar again after this long; so does a resume that never brings the session back.
export const ANSWER_WAIT_MS = 15_000;
const RESUME_WAIT_MS = 10_000;
// The note field shows its count from here on.
const NOTE_COUNT_FROM = 400;
const LONG_LINE = 32;
const GHOSTS = 6;
// The canvas reaches this far into the padding on each side of the scroll area (scheme.css, .scanvas-frame).
export const FRAME_BLEED = 8;
// A resize lays the scheme out again once it has settled for this long.
export const REFIT_MS = 150;
export const NOT_CONNECTED = 'Not connected to the CodeRay core.';
export const NO_ANSWER = 'The CodeRay core did not answer.';
const GUARD_HINT = 'The agent was asked to wait for your answer. Its edits are not blocked.';
const DECIDED: Record<'approved' | 'notes' | 'answered', string> = { approved: 'Approved', notes: 'Notes sent', answered: 'Answered in the terminal' };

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

/** The note on `path` set to `text`, in place; an empty text removes it. */
function withNote(notes: PlanNote[], path: string, text: string): PlanNote[] {
  const trimmed = text.trim();
  const at = notes.findIndex((note) => note.path === path);
  if (trimmed === '') return at === -1 ? notes : notes.filter((_, index) => index !== at);
  if (at === -1) return [...notes, { path, text: trimmed }];
  return notes[at]!.text === trimmed ? notes : notes.map((note, index) => (index === at ? { path, text: trimmed } : note));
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

export function PlanScheme({ card, plan, send, results, drafts, onDrafts, onDone, onResume }: PlanSchemeProps) {
  const ids = useId();
  const pending = plan.status === 'pending';
  const live = isLive(card);

  // The layout: null while the code index is read.
  const paths = useMemo(() => plan.parts.map((part) => part.path), [plan.parts]);
  const links = useMemo(() => plan.links.map(({ from, to }) => ({ from, to })), [plan.links]);
  const layoutKey = JSON.stringify([paths, links.map(({ from, to }) => [from, to])]);
  const [laid, setLaid] = useState<LaidOut | null>(() => (paths.length === 0 ? gridOf([]) : null));
  const [unlinked, setUnlinked] = useState(false);

  // The width the scheme has room for: a wider one wraps into rows.
  const scroll = useRef<HTMLDivElement | null>(null);
  const [fit, setFit] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const widthOf = (inner: number) => Math.round(inner) + 2 * FRAME_BLEED;
    const style = window.getComputedStyle(node);
    const first = node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    if (first > 0) setFit(widthOf(first));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver((entries) => {
      const width = entries[entries.length - 1]?.contentRect.width;
      if (!width) return;
      clearTimeout(timer);
      timer = setTimeout(() => setFit(widthOf(width)), REFIT_MS);
    });
    observer.observe(node);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    let current = true;
    layoutScheme(paths, links, fit).then(
      (next) => {
        if (!current) return;
        setLaid(next);
        setUnlinked(false);
      },
      () => {
        if (!current) return;
        setLaid(gridOf(paths));
        setUnlinked(true);
      },
    );
    return () => {
      current = false;
    };
    // The key stands for the paths and links: their arrays are new with every snapshot.
  }, [layoutKey, fit]);

  // The summary is clamped to three lines, with More when it runs past them.
  const summary = useRef<HTMLParagraphElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);
  useLayoutEffect(() => {
    const node = summary.current;
    if (!node || expanded) return;
    const measure = () => setClamped(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded, plan.summary]);

  // Notes: one per part, edited in a field under the scheme, plus notes on the whole plan. Text typed and not saved yet goes with the
  // answer as well, so the pins, the count and the limits are those of what would be typed.
  const [editing, setEditing] = useState<{ path: string; text: string } | null>(null);
  const [free, setFree] = useState('');
  const typed = editing === null ? drafts : withNote(drafts, editing.path, editing.text);
  const listed = noteList(free.trim() === '' ? typed : [...typed, { path: null, text: free.trim() }], plan.parts);
  const pins = new Map(listed.filter((note) => note.path !== null).map((note) => [note.path!, note.pin]));
  const notes: PlanNote[] = listed.map(({ path, text }) => ({ path, text }));
  // The saved notes, under the scheme; the one being edited is in its field. Their pins are the ones the answer would number.
  const saved = noteList(drafts, plan.parts).filter((note) => note.path === null || note.path !== editing?.path);
  const partButtons = useRef(new Map<string, HTMLButtonElement>());
  const freeField = useRef<HTMLTextAreaElement | null>(null);
  const editor = useRef<HTMLDivElement | null>(null);
  const editingPath = editing?.path ?? null;
  useEffect(() => {
    if (editingPath !== null) editor.current?.scrollIntoView({ block: 'nearest' });
  }, [editingPath]);
  // A part whose note was just saved is scrolled into view with its pin, which sits over its corner, once the pin is there.
  const [reveal, setReveal] = useState<string | null>(null);
  const revealPin = reveal === null ? undefined : pins.get(reveal);
  useEffect(() => {
    if (reveal === null || revealPin === undefined) return;
    partButtons.current.get(reveal)?.querySelector('.spart-pin')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    setReveal(null);
  }, [reveal, revealPin]);

  const select = (path: string) => {
    const kept = editing === null ? drafts : withNote(drafts, editing.path, editing.text);
    if (kept !== drafts) onDrafts(kept);
    if (editing?.path === path) {
      setEditing(null);
      return;
    }
    setEditing({ path, text: kept.find((note) => note.path === path)?.text ?? '' });
  };

  const closeEditor = (save: boolean) => {
    if (editing === null) return;
    if (save) {
      const next = withNote(drafts, editing.path, editing.text);
      if (next !== drafts) onDrafts(next);
      if (editing.text.trim() !== '') setReveal(editing.path);
    }
    setEditing(null);
    partButtons.current.get(editing.path)?.focus();
  };

  const onEditorKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      event.preventDefault();
      closeEditor(false);
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      closeEditor(true);
    }
  };

  const onFreeKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && free !== '') {
      event.stopPropagation();
      event.preventDefault();
      setFree('');
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      const text = free.trim();
      if (text === '') return;
      onDrafts([...drafts, { path: null, text }]);
      setFree('');
    }
  };

  const remove = (note: ListedNote) => {
    onDrafts(drafts.filter((_, index) => index !== note.index));
    if (note.path === null) freeField.current?.focus();
    else partButtons.current.get(note.path)?.focus();
  };

  // The answer: sent with a request id, waited for until the core's result.
  const [answering, setAnswering] = useState<Answering | null>(null);
  const result = answering?.requestId ? results.get(answering.requestId) : undefined;
  const busy = answering !== null && answering.requestId !== null && result === undefined && !answering.unanswered;
  const failure = answering === null ? null
    : answering.requestId === null ? NOT_CONNECTED
      : result !== undefined ? result.error
        : answering.unanswered ? NO_ANSWER : null;
  const waitingFor = busy ? answering!.requestId : null;
  useEffect(() => {
    if (waitingFor === null) return;
    const timer = setTimeout(() => setAnswering((current) => (current?.requestId === waitingFor ? { ...current, unanswered: true } : current)), ANSWER_WAIT_MS);
    return () => clearTimeout(timer);
  }, [waitingFor]);

  const bar = useRef<HTMLDivElement | null>(null);
  const done = useRef(onDone);
  done.current = onDone;
  const answered = result !== undefined && result.error === null ? answering!.requestId : null;
  // The answer's button is gone once the plan shows as answered: the keyboard goes back to the work unless the owner has moved it elsewhere.
  useEffect(() => {
    if (answered === null) return;
    const active = document.activeElement;
    if (active === null || active === document.body || bar.current?.contains(active)) done.current();
  }, [answered]);

  const limits: Record<AnswerKind, string | null> = { approve: answerLimit({ kind: 'approve', notes }), notes: answerLimit({ kind: 'notes', notes }) };
  const reason = limits.approve ?? (notes.length > 0 ? limits.notes : null);
  const typedLength = notesLength(notes);
  const reasonId = `${ids}-reason`;
  const noteId = `${ids}-note`;

  const answer = (kind: AnswerKind) => {
    if (busy || limits[kind] !== null) return;
    const requestId = crypto.randomUUID();
    const sent = send({ type: 'board.plan.answer', requestId, cardId: card.id, planId: plan.id, revision: plan.revision, answer: { kind, notes } });
    setAnswering({ requestId: sent ? requestId : null, kind, unanswered: false });
  };

  const { resuming, resume } = useResume(card, send, onResume);

  const parts = useMemo(() => new Map(plan.parts.map((part) => [part.path, part])), [plan.parts]);
  const tone = (from: string, to: string): LinkTone => {
    if (parts.get(to)?.kind === 'missing' || parts.get(from)?.kind === 'missing') return 'missing';
    return plan.links.some((link) => link.from === from && link.to === to && link.source === 'agent') ? 'claim' : 'code';
  };
  const claims = laid !== null && laid.links.some((link) => tone(link.from, link.to) === 'claim');

  const renderPart = (path: string) => {
    const part = parts.get(path)!;
    const line = statusLine(part);
    return (
      <SchemePart
        ref={(node: HTMLButtonElement | null) => {
          if (node) partButtons.current.set(path, node);
          else partButtons.current.delete(path);
        }}
        path={path}
        line={line}
        kind={part.kind}
        pin={pending ? pins.get(path) : undefined}
        selected={editing?.path === path}
        onSelect={pending ? () => select(path) : undefined}
        controls={noteId}
        ariaLabel={`${path}, ${line}`}
        title={part.kind === 'missing' || line.length > LONG_LINE ? line : undefined}
      />
    );
  };

  const actionButton = (kind: AnswerKind, label: string, primary: boolean, hint: string) => {
    const waiting = busy && answering!.kind === kind;
    const blocked = (busy && !waiting) || limits[kind] !== null;
    return (
      <button
        type="button"
        className={`${primary ? 'bsess-primary' : 'bsess-secondary'}${waiting ? ' is-loading' : ''}`}
        aria-busy={waiting}
        aria-disabled={blocked || undefined}
        aria-describedby={limits[kind] !== null ? reasonId : undefined}
        title={hint}
        onClick={() => answer(kind)}
      >
        <span className="bsess-label">
          {primary && <CheckIcon />}
          {label}
        </span>
        {waiting && <span className="bspin" aria-hidden="true" />}
      </button>
    );
  };

  return (
    <div className="pscheme">
      <div ref={scroll} className="pscheme-scroll">
        <div className="pscheme-intro">
          {plan.summary.trim() !== '' && (
            <div className="pscheme-summary-wrap">
              <p id={`${ids}-summary`} ref={summary} className={expanded ? 'pscheme-summary is-open' : 'pscheme-summary'}>{plan.summary}</p>
              {(clamped || expanded) && (
                <button type="button" className="pscheme-more" aria-expanded={expanded} aria-controls={`${ids}-summary`} onClick={() => setExpanded(!expanded)}>
                  {expanded ? 'Less' : 'More'}
                </button>
              )}
            </div>
          )}
          <p className="pscheme-meta">{countLine(plan)}</p>
          {pending && live && <p className="pscheme-meta" title={GUARD_HINT}>Stops by instruction</p>}
        </div>

        {laid === null ? (
          <div className="scheme-wait" aria-busy="true">
            <p className="scheme-wait-line">{`Reading the code index · ${files(plan.parts.length)}`}</p>
            <div className="scheme-ghosts" aria-hidden="true">
              {Array.from({ length: Math.min(plan.parts.length, GHOSTS) }, (_, index) => <span key={index} className="scheme-ghost" />)}
            </div>
          </div>
        ) : (
          <>
            <ul className="slegend" aria-label="Legend">
              <li><span className="slegend-swatch new" aria-hidden="true" />new file</li>
              <li><span className="slegend-swatch change" aria-hidden="true" />will change</li>
              <li><span className="slegend-swatch read" aria-hidden="true" />read only</li>
              <li><span className="slegend-swatch missing" aria-hidden="true" />not in the code</li>
              {claims && (
                <li title="A link the agent named that the code index does not show">
                  <svg className="slegend-claim" viewBox="0 0 16 12" aria-hidden="true"><path d="M1 6h14" /></svg>
                  agent's claim
                </li>
              )}
            </ul>
            {unlinked && <p className="pscheme-meta">The links could not be laid out. The parts are listed in the plan's order.</p>}
            <SchemeCanvas laid={laid} tone={tone} label={`Plan scheme, ${files(plan.parts.length)}`} renderPart={renderPart} />
          </>
        )}

        {pending && (
          <div className="pscheme-notes">
            <p className="pscheme-hint">Your notes go to the agent with your answer. Click a part to add one.</p>
            {editing !== null && (
              <div key={editing.path} ref={editor} className="pscheme-editor">
                <div className="pscheme-editor-head">
                  <Path path={editing.path} />
                  <span className="pscheme-keys">Enter saves · Shift+Enter for a new line · Esc cancels</span>
                </div>
                <textarea
                  id={noteId}
                  className="pscheme-field"
                  placeholder="Note for the agent"
                  aria-label={`Note on ${editing.path}`}
                  value={editing.text}
                  maxLength={MAX_NOTE}
                  rows={2}
                  autoFocus
                  onChange={(event) => setEditing({ path: editing.path, text: event.target.value })}
                  onKeyDown={onEditorKey}
                />
                {editing.text.length > NOTE_COUNT_FROM && <span className="pscheme-count">{`${editing.text.length} of ${MAX_NOTE}`}</span>}
              </div>
            )}
            {saved.length > 0 && (
              <ul className="pscheme-list" aria-label="Notes">
                {saved.map((note) => (
                  <li key={note.index} className="pscheme-note">
                    {note.path === null ? <span className="pscheme-mark" aria-hidden="true" /> : <span className="spart-pin" aria-hidden="true">{pins.get(note.path) ?? note.pin}</span>}
                    <div className="pscheme-note-body">
                      {note.path === null ? <span className="pscheme-note-whole">Whole plan</span> : <Path path={note.path} />}
                      <p className="pscheme-note-text">{note.text}</p>
                      {note.text.length > MAX_NOTE && <span className="pscheme-count is-over">{`${note.text.length} of ${MAX_NOTE}`}</span>}
                    </div>
                    <button
                      type="button"
                      className="pscheme-remove"
                      aria-label={note.path === null ? 'Remove the note on the whole plan' : `Remove note ${pins.get(note.path) ?? note.pin}`}
                      onClick={() => remove(note)}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <textarea
              ref={freeField}
              className="pscheme-field"
              placeholder="Add a note for the whole plan"
              aria-label="Add a note for the whole plan"
              value={free}
              maxLength={MAX_NOTE}
              rows={1}
              onChange={(event) => setFree(event.target.value)}
              onKeyDown={onFreeKey}
            />
          </div>
        )}
      </div>

      {plan.status === 'superseded' ? (
        <div className="pscheme-bar">
          <p className="pscheme-state">This plan was for an earlier conversation.</p>
        </div>
      ) : (
        <div ref={bar} className="pscheme-bar">
          {plan.editedBeforeAnswer.length > 0 && (
            <p className="pscheme-edited">
              <WarnIcon />
              <span>
                {'Edited before your answer: '}
                {plan.editedBeforeAnswer.map((path, index) => (
                  <span key={path}>
                    {index > 0 && ', '}
                    <span className="bmono">{path}</span>
                  </span>
                ))}
              </span>
            </p>
          )}
          {pending && plan.gitless && <p className="pscheme-meta">No git here: edits before your answer are not detected</p>}
          {!pending ? (
            <p className="pscheme-state">
              {DECIDED[plan.status as keyof typeof DECIDED]}
              {plan.decidedAt !== null && (
                <>
                  {' · '}
                  <time dateTime={new Date(plan.decidedAt).toISOString()}>{clock(plan.decidedAt)}</time>
                </>
              )}
            </p>
          ) : !live ? (
            <div className="pscheme-actions">
              <p className="pscheme-state">Resume the session to answer</p>
              <button type="button" className={resuming ? 'bsess-secondary is-loading' : 'bsess-secondary'} aria-busy={resuming} onClick={resume}>
                <span className="bsess-label">Resume</span>
                {resuming && <span className="bspin" aria-hidden="true" />}
              </button>
            </div>
          ) : (
            <>
              {failure !== null && <p className="pscheme-error" role="alert">{failure}</p>}
              {reason !== null && <p id={reasonId} className="pscheme-error">{reason}</p>}
              <div className="pscheme-actions">
                {actionButton('approve', 'Approve plan', true, notes.length > 0 ? 'Approves the plan and sends your notes with it' : 'Approves the plan as it is')}
                {notes.length > 0 && actionButton('notes', `Send ${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`, false, 'Sends your notes and asks the agent to revise the plan')}
                {typedLength > COUNT_FROM && <span className={typedLength > MAX_TYPED ? 'pscheme-count is-over' : 'pscheme-count'}>{`${typedLength} of ${MAX_TYPED}`}</span>}
                <span className="pscheme-or">or answer in the terminal</span>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
