import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { MAX_REVIEW_FILES, MAX_TYPED, sendBackText, type CardReviewView, type CardView, type ClientMessage, type ReviewAnswerInput, type ReviewFileKind } from '@ide/protocol';
import { isLive } from '../board/board-model';
import { ANSWER_WAIT_MS, CheckIcon, clock, files, FRAME_BLEED, NO_ANSWER, NOT_CONNECTED, Path, REFIT_MS, useResume, WarnIcon } from './scheme-shared';
import { changedFiles, directoriesOf, drawn, groupCounts, reviewCountLine, reviewStatusLine, summaryBody, UNCHANGED, worthALook } from './review-scheme-model';
import { SchemeCanvas, type LinkTone } from './SchemeCanvas';
import { SchemeDiff } from './SchemeDiff';
import { layoutReview, type LaidOut } from './scheme-layout';
import type { AskedQuestion, SchemeResult } from './SchemePane';
import { Numbers, SchemePart, type PartKind } from './SchemePart';

export interface ReviewSchemeProps {
  card: CardView;
  review: CardReviewView;
  send: (message: ClientMessage) => boolean;
  results: ReadonlyMap<string, SchemeResult>;
  /** Hands the keyboard back to the work once the review is answered from the pane. */
  onDone: () => void;
  /** Resumes a stopped card; without it the pane asks the core itself. */
  onResume?: () => void;
  /** Given while the pane hides the terminal: the hint that points to the terminal becomes the way to it, and an Ask why shows the terminal once it has sent. */
  onShowTerminal?: () => void;
  /** The questions asked about this review, kept by the board so they outlive the pane. */
  questions: AskedQuestion[];
  onQuestions: (questions: AskedQuestion[]) => void;
}

type AnswerKind = ReviewAnswerInput['kind'] | 'refresh';

interface Answering {
  /** The review it answers: a new review leaves it behind. */
  reviewId: string;
  /** null when it could not be sent. */
  requestId: string | null;
  kind: AnswerKind;
  /** The file an Ask why asks about. */
  path: string | null;
  /** The core has not answered it in time. */
  unanswered: boolean;
}

interface Opened {
  reviewId: string;
  path: string;
  /** null when it could not be sent. */
  requestId: string | null;
  unanswered: boolean;
}

type Group = 'tests' | 'more';

// The keys of the parts that stand for several files; no path starts with NUL.
const GROUP_KEY: Record<Group, string> = { tests: '\u0000tests', more: '\u0000more' };
const PART_KIND: Record<ReviewFileKind, PartKind> = {
  'as-planned': 'plain', 'no-plan': 'plain', 'off-plan': 'off', 'not-changed': 'skip', unreported: 'unreported', 'reported-unchanged': 'unreported',
};
const DECIDED: Record<'accepted' | 'sent-back' | 'answered', string> = { accepted: 'Accepted', 'sent-back': 'Sent back', answered: 'Answered in the terminal' };
const LONG_LINE = 32;
const GHOSTS = 6;
// What the core types around a send back note: the note may take the rest of what one answer can type.
const SEND_BACK_ROOM = MAX_TYPED - sendBackText(['']).length;
const NO_DIFF = 'The CodeRay core sent no diff.';

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;
const fileName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

const MinusIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" /><path d="M5.5 8h5" /></svg>
);

export function ReviewScheme({ card, review, send, results, onDone, onResume, onShowTerminal, questions, onQuestions }: ReviewSchemeProps) {
  const ids = useId();
  const owner = review.source === 'owner';
  const pending = !owner && review.status === 'pending';
  const live = isLive(card);
  const answerable = pending && live;

  const { parts, tests, more } = useMemo(() => drawn(review.files), [review.files]);
  const byPath = useMemo(() => new Map(review.files.map((file) => [file.path, file])), [review.files]);
  const groupOf = useMemo(() => new Map<string, Group>([...tests.map((file) => [file.path, 'tests'] as const), ...more.map((file) => [file.path, 'more'] as const)]), [tests, more]);
  const keys = useMemo(
    () => [...parts.map((file) => file.path), ...(tests.length > 0 ? [GROUP_KEY.tests] : []), ...(more.length > 0 ? [GROUP_KEY.more] : [])],
    [parts, tests, more],
  );
  // A link to a grouped test file goes to the group; one into the overflow is not drawn. A link the code shows wins over the agent's claim of it.
  const sources = useMemo(() => {
    const onCanvas = new Set(parts.map((file) => file.path));
    const end = (path: string) => (onCanvas.has(path) ? path : groupOf.get(path) === 'tests' ? GROUP_KEY.tests : null);
    const found = new Map<string, { from: string; to: string; source: 'code' | 'agent' }>();
    for (const link of review.links) {
      const from = end(link.from);
      const to = end(link.to);
      if (from === null || to === null || from === to) continue;
      const key = `${from}\n${to}`;
      if (found.get(key)?.source !== 'code') found.set(key, { from, to, source: link.source });
    }
    return found;
  }, [review.links, parts, groupOf]);
  const links = useMemo(() => [...sources.values()].map(({ from, to }) => ({ from, to })), [sources]);
  const layoutKey = JSON.stringify([keys, links.map(({ from, to }) => [from, to])]);

  // The file whose diff is open, in place of the scheme.
  const [opened, setOpened] = useState<Opened | null>(null);
  const open = opened !== null && opened.reviewId === review.id && byPath.has(opened.path) ? opened : null;

  // The width the scheme has room for, from the scroll area; it is measured again when the scheme comes back from a diff.
  const scroll = useRef<HTMLDivElement | null>(null);
  const [fit, setFit] = useState<number | undefined>(undefined);
  const showing = open === null;
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!showing || !node) return;
    let first = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver((entries) => {
      const width = entries[entries.length - 1]?.contentRect.width;
      if (!width) return;
      clearTimeout(timer);
      const next = Math.round(width) + 2 * FRAME_BLEED;
      if (first) setFit(next);
      else timer = setTimeout(() => setFit(next), REFIT_MS);
      first = false;
    });
    observer.observe(node);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [showing]);

  // Parts nothing links to are a grid there at once; linked ones wait for ELK, and that layout is kept while a new one is worked out for the
  // same parts, so a refresh does not flash.
  const grid = useMemo(() => {
    if (keys.length === 0 || links.length > 0) return null;
    const now = layoutReview(keys, [], fit);
    return now instanceof Promise ? null : now;
    // The key stands for the parts and links: their arrays are new with every snapshot.
  }, [layoutKey, fit]);
  const [laid, setLaid] = useState<LaidOut | null>(null);
  const [unlinked, setUnlinked] = useState(false);
  useEffect(() => {
    if (keys.length === 0 || links.length === 0) return;
    let current = true;
    Promise.resolve(layoutReview(keys, links, fit)).then(
      (next) => {
        if (!current) return;
        setLaid(next);
        setUnlinked(false);
      },
      () => {
        if (!current) return;
        setLaid(layoutReview(keys, [], fit) as LaidOut);
        setUnlinked(true);
      },
    );
    return () => {
      current = false;
    };
    // The key stands for the parts and links: their arrays are new with every snapshot.
  }, [layoutKey, fit]);
  const keySet = useMemo(() => new Set(keys), [keys]);
  const shown = grid ?? (laid !== null && laid.parts.length === keys.length && laid.parts.every((part) => keySet.has(part.path)) ? laid : null);

  // The summary under the heading is clamped to three lines, with More when it runs past them.
  const body = summaryBody(review);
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
  }, [expanded, body]);

  // The selected file: the owner's pick while the review has it, else the first flagged file that has a diff.
  const [picked, setPicked] = useState<string | null>(null);
  const fallback = parts.find((file) => (file.kind === 'off-plan' || file.kind === 'unreported'))?.path ?? null;
  const selected = picked !== null && byPath.has(picked) ? picked : fallback;
  const [group, setGroup] = useState<Group | null>(null);
  const groupFiles = group === 'tests' ? tests : group === 'more' ? more : [];
  const listId = `${ids}-list`;
  const list = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (group !== null) list.current?.scrollIntoView({ block: 'nearest' });
  }, [group]);

  const partButtons = useRef(new Map<string, HTMLButtonElement>());
  const keep = (key: string) => (node: HTMLButtonElement | null) => {
    if (node) partButtons.current.set(key, node);
    else partButtons.current.delete(key);
  };
  // Back from a diff puts the keyboard on the file's part again, or on the group that lists it.
  const [refocus, setRefocus] = useState<string | null>(null);
  useEffect(() => {
    if (refocus === null) return;
    const holder = groupOf.get(refocus);
    (partButtons.current.get(refocus) ?? (holder ? partButtons.current.get(GROUP_KEY[holder]) : undefined))?.focus();
    setRefocus(null);
  }, [refocus, groupOf]);

  const openDiff = (path: string) => {
    const requestId = crypto.randomUUID();
    const sent = send({ type: 'board.review.diff', requestId, cardId: card.id, path });
    setPicked(path);
    setOpened({ reviewId: review.id, path, requestId: sent ? requestId : null, unanswered: false });
  };
  const closeDiff = () => {
    if (open === null) return;
    setOpened(null);
    setRefocus(open.path);
  };
  const diffResult = open?.requestId ? results.get(open.requestId) : undefined;
  const diffWait = open !== null && open.requestId !== null && diffResult === undefined && !open.unanswered ? open.requestId : null;
  useEffect(() => {
    if (diffWait === null) return;
    const timer = setTimeout(() => setOpened((current) => (current?.requestId === diffWait ? { ...current, unanswered: true } : current)), ANSWER_WAIT_MS);
    return () => clearTimeout(timer);
  }, [diffWait]);
  const diffError = open === null ? null
    : open.requestId === null ? NOT_CONNECTED
      : diffResult !== undefined ? (diffResult.error ?? (diffResult.diff ? null : NO_DIFF))
        : open.unanswered ? NO_ANSWER : null;

  // The answer, a question or a refresh: sent with a request id, waited for until the core's result.
  const [lastAnswer, setAnswering] = useState<Answering | null>(null);
  const answering = lastAnswer?.reviewId === review.id ? lastAnswer : null;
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

  // A file reads Asked once the core has typed its question.
  const asked = (path: string) => questions.some((question) => question.path === path && results.get(question.requestId)?.error === null);

  // Send back takes a note in a field over the bar; what is typed there goes with Send back, and Accept waits until it is sent or cleared.
  // The note belongs to its review: a new one closes it.
  const [noteState, setNoteState] = useState<{ reviewId: string; text: string } | null>(null);
  const noteOpen = noteState?.reviewId === review.id;
  const note = noteOpen ? noteState!.text : '';
  const setNote = (text: string) => setNoteState({ reviewId: review.id, text });
  const closeNote = () => setNoteState(null);
  const [cut, setCut] = useState(false);
  const noteField = useRef<HTMLTextAreaElement | null>(null);
  const sendBackButton = useRef<HTMLButtonElement | null>(null);
  const noteTyped = noteOpen && note.trim() !== '';

  const answer = (input: ReviewAnswerInput) => {
    if (busy) return;
    const requestId = crypto.randomUUID();
    const sent = send({ type: 'board.review.answer', requestId, cardId: card.id, reviewId: review.id, answer: input });
    setAnswering({ reviewId: review.id, requestId: sent ? requestId : null, kind: input.kind, path: input.kind === 'ask-why' ? input.path : null, unanswered: false });
    if (sent && input.kind === 'ask-why') onQuestions([...questions, { path: input.path, requestId }]);
  };

  const refresh = () => {
    if (busy) return;
    const requestId = crypto.randomUUID();
    const sent = send({ type: 'board.review.refresh', requestId, cardId: card.id });
    setAnswering({ reviewId: review.id, requestId: sent ? requestId : null, kind: 'refresh', path: null, unanswered: false });
  };

  const sendBack = () => {
    if (busy) return;
    if (!noteOpen) {
      setNote('');
      return;
    }
    const text = note.trim();
    if (text === '') noteField.current?.focus();
    else answer({ kind: 'send-back', notes: [text] });
  };

  const onNoteKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      event.preventDefault();
      closeNote();
      setCut(false);
      sendBackButton.current?.focus();
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      const text = note.trim();
      if (text !== '') answer({ kind: 'send-back', notes: [text] });
    }
  };

  const bar = useRef<HTMLDivElement | null>(null);
  const done = useRef(onDone);
  done.current = onDone;
  const decided = result !== undefined && result.error === null && (answering!.kind === 'accept' || answering!.kind === 'send-back') ? answering!.requestId : null;
  // The answer's buttons are gone once the review shows as answered: the keyboard goes back to the work unless the owner has moved it elsewhere.
  useEffect(() => {
    if (decided === null) return;
    closeNote();
    setCut(false);
    const active = document.activeElement;
    if (active === null || active === document.body || bar.current?.contains(active)) done.current();
  }, [decided]);

  // A question for the agent is answered in the terminal: with the terminal hidden, it is shown once the question has gone.
  const askedId = result !== undefined && result.error === null && answering!.kind === 'ask-why' ? answering!.requestId : null;
  const showTerminal = useRef(onShowTerminal);
  showTerminal.current = onShowTerminal;
  useEffect(() => {
    if (askedId !== null) showTerminal.current?.();
  }, [askedId]);

  const { resuming, resume } = useResume(card, send, onResume);

  const tone = (from: string, to: string): LinkTone => (sources.get(`${from}\n${to}`)?.source === 'agent' ? 'claim' : 'code');
  const worth = worthALook(review);
  const changed = changedFiles(review).length;
  const countLine = reviewCountLine(review, review.files.length >= MAX_REVIEW_FILES ? card.control.filesChanged : null);
  const empty = review.files.length === 0;
  const hasUnreported = review.files.some((file) => file.kind === 'unreported' || file.kind === 'reported-unchanged');
  const legend: [PartKind, string][] = [
    ...(review.planId !== null ? ([['plain', 'as planned'], ['off', 'not in the plan'], ['skip', 'planned, not changed']] as [PartKind, string][]) : []),
    ...(hasUnreported ? ([['unreported', 'not in your review']] as [PartKind, string][]) : []),
  ];

  const target = selected === null ? null : (byPath.get(selected) ?? null);
  const diffless = target !== null && UNCHANGED.has(target.kind);

  const toggleGroup = (next: Group) => setGroup((current) => (current === next ? null : next));

  const renderPart = (key: string) => {
    if (key === GROUP_KEY.tests || key === GROUP_KEY.more) {
      const which: Group = key === GROUP_KEY.tests ? 'tests' : 'more';
      const members = which === 'tests' ? tests : more;
      const label = which === 'tests' ? plural(members.length, 'test file', 'test files') : plural(members.length, 'more file', 'more files');
      const line = which === 'tests' ? `${groupCounts(members)} · ${label}` : groupCounts(members);
      return (
        <SchemePart
          ref={keep(key)}
          path={key}
          name={{ dir: directoriesOf(members), file: label }}
          line={line}
          kind={which === 'tests' ? 'plain' : 'more'}
          selected={group === which}
          onSelect={() => toggleGroup(which)}
          controls={listId}
          ariaLabel={`${label}, ${line}`}
          title={`${which === 'tests' ? 'Show' : 'List'} the ${label}`}
        />
      );
    }
    const file = byPath.get(key)!;
    const line = reviewStatusLine(file);
    return (
      <SchemePart
        ref={keep(key)}
        path={key}
        line={line}
        kind={PART_KIND[file.kind]}
        selected={selected === key}
        onSelect={() => setPicked(key)}
        onOpen={UNCHANGED.has(file.kind) ? undefined : () => openDiff(key)}
        ariaLabel={`${key}, ${line}`}
        title={line.length > LONG_LINE ? line : undefined}
      />
    );
  };

  const actionButton = (kind: 'accept' | 'send-back', label: string, primary: boolean, onClick: () => void, hint: string, blockedToo = false) => {
    const waiting = busy && answering!.kind === kind;
    const blocked = (busy && !waiting) || blockedToo;
    return (
      <button
        ref={kind === 'send-back' ? sendBackButton : undefined}
        type="button"
        className={`${primary ? 'bsess-primary' : 'bsess-secondary'}${waiting ? ' is-loading' : ''}`}
        aria-busy={waiting}
        aria-disabled={blocked || undefined}
        title={hint}
        onClick={() => {
          if (!blocked) onClick();
        }}
      >
        <span className="bsess-label">
          {primary && <CheckIcon />}
          {label}
        </span>
        {waiting && <span className="bspin" aria-hidden="true" />}
      </button>
    );
  };

  const openDiffButton = !empty && open === null && (
    <button
      type="button"
      className="bsess-secondary"
      aria-disabled={target === null || diffless || undefined}
      title={target === null ? 'Select a file to open its diff' : diffless ? 'This file did not change, so it has no diff' : `Open the diff of ${fileName(target.path)}`}
      onClick={() => {
        if (target !== null && !diffless) openDiff(target.path);
      }}
    >
      Open diff
    </button>
  );

  const refreshWaiting = busy && answering!.kind === 'refresh';
  const refreshButton = (
    <button
      type="button"
      className={refreshWaiting ? 'sghost is-loading' : 'sghost'}
      aria-busy={refreshWaiting}
      aria-disabled={(busy && !refreshWaiting) || undefined}
      title="Count the changes again"
      onClick={refresh}
    >
      <span className="bsess-label">Refresh</span>
      {refreshWaiting && <span className="bspin" aria-hidden="true" />}
    </button>
  );

  const stateLine = (text: string, at: number | null) => (
    <p className="pscheme-state">
      {text}
      {at !== null && (
        <>
          {' · '}
          <time dateTime={new Date(at).toISOString()}>{clock(at)}</time>
        </>
      )}
    </p>
  );

  return (
    // With a diff open, Esc from the bar goes back to the scheme too, before a second one leaves for the terminal.
    <div
      className="pscheme rscheme"
      onKeyDown={open === null ? undefined : (event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        event.preventDefault();
        closeDiff();
      }}
    >
      {open !== null ? (
        <SchemeDiff
          file={byPath.get(open.path)!}
          diff={diffError === null ? (diffResult?.diff ?? null) : null}
          error={diffError}
          onBack={closeDiff}
          onRetry={() => openDiff(open.path)}
        />
      ) : (
        <div ref={scroll} className="pscheme-scroll" tabIndex={-1}>
          <div className="pscheme-intro">
            {body !== '' && (
              <div className="pscheme-summary-wrap">
                <p id={`${ids}-summary`} ref={summary} className={expanded ? 'pscheme-summary is-open' : 'pscheme-summary'}>{body}</p>
                {(clamped || expanded) && (
                  <button type="button" className="pscheme-more" aria-expanded={expanded} aria-controls={`${ids}-summary`} onClick={() => setExpanded(!expanded)}>
                    {expanded ? 'Less' : 'More'}
                  </button>
                )}
              </div>
            )}
            {!(empty && (owner || !review.gitless)) && <p className="pscheme-meta rscheme-count"><Numbers text={countLine} /></p>}
          </div>

          {empty ? (
            (owner || !review.gitless) && (
              <>
                <div className="rscheme-empty">
                  {review.gitless ? <p className="rscheme-empty-line">{countLine}</p> : (
                    <p className="rscheme-empty-line">
                      {'No changes since '}
                      <time dateTime={new Date(review.spanFrom).toISOString()}>{clock(review.spanFrom)}</time>
                    </p>
                  )}
                  {owner && refreshButton}
                </div>
                {owner && failure !== null && <p className="pscheme-error" role="alert">{failure}</p>}
              </>
            )
          ) : shown === null ? (
            <div className="scheme-wait" aria-busy="true">
              <p className="scheme-wait-line">{changed > 0 ? `Reading the real diff · ${files(changed)}` : 'Reading the real diff'}</p>
              <div className="scheme-ghosts" aria-hidden="true">
                {Array.from({ length: Math.min(keys.length, GHOSTS) }, (_, index) => <span key={index} className="scheme-ghost" />)}
              </div>
            </div>
          ) : (
            <>
              {legend.length > 0 && (
                <ul className="slegend" aria-label="Legend">
                  {legend.map(([kind, label]) => (
                    <li key={kind}><span className={`slegend-swatch ${kind}`} aria-hidden="true" />{label}</li>
                  ))}
                </ul>
              )}
              {unlinked && <p className="pscheme-meta">The links could not be laid out.</p>}
              <SchemeCanvas laid={shown} tone={tone} label={`Review scheme, ${files(review.files.length)}`} renderPart={renderPart} />
              {groupFiles.length > 0 && (
                <div id={listId} ref={list} className="rscheme-group">
                  <ul className="rscheme-files" aria-label={group === 'tests' ? 'Test files' : 'More files'}>
                    {groupFiles.map((file) => {
                      const line = reviewStatusLine(file);
                      const opens = !UNCHANGED.has(file.kind);
                      return (
                        <li key={file.path}>
                          <button
                            ref={keep(file.path)}
                            type="button"
                            className={selected === file.path ? 'rscheme-file is-selected' : 'rscheme-file'}
                            aria-pressed={selected === file.path}
                            aria-label={`${file.path}, ${line}`}
                            onClick={() => setPicked(file.path)}
                            onDoubleClick={opens ? () => openDiff(file.path) : undefined}
                            onKeyDown={(event) => {
                              if (!opens || event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                              event.preventDefault();
                              openDiff(file.path);
                            }}
                          >
                            <Path path={file.path} />
                            <span className="rscheme-file-line"><Numbers text={line} /></span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </>
          )}

          {worth.length > 0 && (
            <section className="rscheme-worth" aria-labelledby={`${ids}-worth`}>
              <h3 id={`${ids}-worth`} className="rscheme-worth-head">{pending ? 'Worth a look before you accept' : 'Worth a look'}</h3>
              <ul className="rscheme-rows">
                {worth.map(({ file, text }, index) => {
                  const surprise = !UNCHANGED.has(file.kind);
                  const isAsked = asked(file.path);
                  const waiting = busy && answering!.kind === 'ask-why' && answering!.path === file.path;
                  const blocked = busy && !waiting;
                  const textId = `${ids}-worth-${index}`;
                  return (
                    <li key={file.path} className={surprise ? 'rscheme-row is-surprise' : 'rscheme-row'}>
                      {surprise ? <WarnIcon /> : <MinusIcon />}
                      <p id={textId} className="rscheme-row-text">
                        <Path path={file.path} />
                        {text}
                      </p>
                      {(answerable || isAsked) && (
                        <button
                          type="button"
                          className={waiting ? 'bsess-small rscheme-ask is-loading' : 'bsess-small rscheme-ask'}
                          aria-busy={waiting}
                          aria-disabled={isAsked || blocked || !answerable || undefined}
                          aria-describedby={textId}
                          title={isAsked ? 'The question is in the terminal' : 'Asks the agent in the terminal'}
                          onClick={() => {
                            if (!isAsked && !blocked && answerable) answer({ kind: 'ask-why', path: file.path });
                          }}
                        >
                          <span className="bsess-label">{isAsked ? 'Asked' : 'Ask why'}</span>
                          {waiting && <span className="bspin" aria-hidden="true" />}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </div>
      )}

      {!(owner && empty) && (
        <div ref={bar} className="pscheme-bar">
          {owner ? (
            <>
              {failure !== null && <p className="pscheme-error" role="alert">{failure}</p>}
              <div className="pscheme-actions">
                {openDiffButton}
                {refreshButton}
              </div>
            </>
          ) : review.status === null ? (
            <div className="pscheme-actions">
              <p className="pscheme-state">This review was for an earlier conversation.</p>
              {openDiffButton}
            </div>
          ) : review.status !== 'pending' ? (
            <div className="pscheme-actions">
              {stateLine(DECIDED[review.status], review.decidedAt)}
              {openDiffButton}
            </div>
          ) : !live ? (
            <div className="pscheme-actions">
              <p className="pscheme-state">Resume the session to answer</p>
              <button type="button" className={resuming ? 'bsess-secondary is-loading' : 'bsess-secondary'} aria-busy={resuming} onClick={resume}>
                <span className="bsess-label">Resume</span>
                {resuming && <span className="bspin" aria-hidden="true" />}
              </button>
              {openDiffButton}
            </div>
          ) : (
            <>
              {failure !== null && <p className="pscheme-error" role="alert">{failure}</p>}
              {noteOpen && (
                <div className="pscheme-editor">
                  <div className="pscheme-editor-head">
                    <span className="rscheme-note-title">Send back with a note</span>
                    <span className="pscheme-keys">Enter sends · Shift+Enter for a new line · Esc cancels</span>
                  </div>
                  <textarea
                    ref={noteField}
                    className="pscheme-field"
                    placeholder="What should change?"
                    aria-label="What should change?"
                    value={note}
                    maxLength={SEND_BACK_ROOM}
                    rows={2}
                    autoFocus
                    onChange={(event) => {
                      setNote(event.target.value);
                      if (event.target.value.length < SEND_BACK_ROOM) setCut(false);
                    }}
                    onPaste={(event) => {
                      const field = event.currentTarget;
                      const kept = note.length - (field.selectionEnd - field.selectionStart);
                      setCut(kept + event.clipboardData.getData('text').length > SEND_BACK_ROOM);
                    }}
                    onKeyDown={onNoteKey}
                  />
                  {cut && <span className="pscheme-count is-over" role="status">{`The paste was cut to ${SEND_BACK_ROOM} characters, the most one answer can type.`}</span>}
                </div>
              )}
              <div className="pscheme-actions">
                {actionButton('accept', 'Accept changes', true, () => answer({ kind: 'accept' }), noteTyped ? 'Send back your note, or clear it to accept' : 'Accepts the changes', noteTyped)}
                {actionButton('send-back', 'Send back', false, sendBack, noteTyped ? 'Sends your note to the agent' : 'Asks the agent to change something')}
                {openDiffButton}
                {onShowTerminal ? (
                  <button type="button" className="pscheme-or is-button" onClick={onShowTerminal}>or answer in the terminal</button>
                ) : (
                  <span className="pscheme-or">or answer in the terminal</span>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
