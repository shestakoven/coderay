import { useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import type { BackgroundAiStatus, CardControl, CardView, ClientMessage, FileDiff, MapSnapshot, PlanNote } from '@ide/protocol';
import { isLive } from '../board/board-model';
import { C4View } from '../c4/C4View';
import { OverviewPending, OverviewView } from '../overview/OverviewView';
import { NO_PLAN_OVERLAY, PlanOverlayContext } from '../plan/overlay';
import { isMac } from '../project/shortcuts';
import type { TerminalHub } from '../terminal/terminal-hub';
import { overlayFor } from './plan-overlay-marks';
import { PlanScheme } from './PlanScheme';
import { ReviewScheme } from './ReviewScheme';
import { reviewHeading } from './review-scheme-model';
import { Splitter } from './Splitter';
import './scheme.css';

export type SchemeTab = 'plan' | 'review' | 'overview' | 'c4';

export type SchemeResult = { error: string | null; diff?: FileDiff };

/** A question asked about a file of a review, by the request that asked it. */
export interface AskedQuestion {
  path: string;
  requestId: string;
}

export const TAB_LABELS: Record<SchemeTab, string> = { plan: 'Plan', review: 'Review', overview: 'Overview', c4: 'C4' };

/** The pane's size along the split: its width beside the terminal, its height under it. */
export const PANE_WIDTH = { min: 420, max: 760, share: 0.44 };
export const PANE_HEIGHT = { min: 200, share: 0.45 };
/** The terminal keeps at least this much beside or above the pane. */
export const TERMINAL_MIN = { width: 520, height: 200 };
/** The pane stacks under the terminal when the session body is narrower than a pane and a terminal side by side, or the window is narrow. */
export const STACK_BELOW = PANE_WIDTH.min + TERMINAL_MIN.width;
export const STACK_WINDOW_BELOW = 900;

export function availableTabs(control: CardControl, snapshot: MapSnapshot | null): SchemeTab[] {
  return [
    ...(control.plan ? ['plan' as const] : []),
    'review',
    ...(snapshot?.overview ? ['overview' as const] : []),
    ...(snapshot?.c4 && snapshot.c4.containers.length > 0 ? ['c4' as const] : []),
  ];
}

/** Every agent card has a scheme: Review is always there to ask for. */
export const showsToggle = (card: CardView, _snapshot: MapSnapshot | null): boolean => card.engine !== 'shell';

/** The tab the pane opens on: the last one while it is there, else Plan when the card has a plan, else Review. */
export const openingTab = (control: CardControl, tabs: SchemeTab[], last: SchemeTab | null): SchemeTab =>
  last !== null && tabs.includes(last) ? last : control.plan ? 'plan' : 'review';

/** What the board keeps of a card's pane while the card is closed: whether it was open, whether it filled the screen, its last tab, and the plan and review it has shown. */
export interface SchemeMemory {
  open: boolean;
  expanded: boolean;
  tab: SchemeTab | null;
  plan: number | null;
  review: number | null;
}

/** A card this window has not shown yet: a plan or review waiting for an answer counts as not shown, so the pane opens on it. */
export const freshMemory = (control: CardControl): SchemeMemory => ({
  open: false,
  expanded: false,
  tab: null,
  plan: control.plan && control.plan.status !== 'pending' ? control.plan.proposedAt : null,
  review: control.review && control.review.status !== 'pending' ? control.review.computedAt : null,
});

export interface SchemePaneProps {
  card: CardView;
  tab: SchemeTab;
  onTab: (tab: SchemeTab) => void;
  onClose: () => void;
  /** The pane fills the whole session body, the terminal hidden; the splitter is not shown. */
  expanded: boolean;
  onExpand: (expanded: boolean) => void;
  /** The size along the split (a height when stacked). */
  width: number;
  onWidth: (px: number) => void;
  /** The splitter's range; the pane's own limits when absent. */
  min?: number;
  max?: number;
  stacked: boolean;
  snapshot: MapSnapshot | null;
  send: (message: ClientMessage) => boolean;
  results: ReadonlyMap<string, SchemeResult>;
  drafts: PlanNote[];
  onDrafts: (notes: PlanNote[]) => void;
  /** The questions asked about the card's review, kept above the pane; without them the pane keeps its own while it is open. */
  questions?: AskedQuestion[];
  onQuestions?: (questions: AskedQuestion[]) => void;
  hub: TerminalHub;
  backgroundAi: BackgroundAiStatus;
  onOpenSettings: () => void;
  /** The review the session view asked for while Review has none: its request id (null when it could not be sent) and how to ask again. */
  reviewAsk?: ReviewAsk;
  /** A splitter drag starts and ends: the session view holds the terminal's size and the stored size until the end. */
  onDragStart?: () => void;
  onDragEnd?: (px: number | null) => void;
  /** Where the first Esc in the pane hands the keyboard: the terminal, or Resume on a stopped card. Without it, the terminal. */
  onEscape?: () => void;
  /** Resumes a stopped card for its plan to be answered; without it the pane asks the core itself. */
  onResume?: () => void;
}

export interface ReviewAsk {
  requestId: string | null;
  /** The core has not answered it in time. */
  unanswered: boolean;
  retry: () => void;
}

const CloseIcon = () => (
  <svg className="bico" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>
);

const ExpandIcon = ({ expanded }: { expanded: boolean }) => (
  <svg className="bico" viewBox="0 0 16 16" aria-hidden="true">
    {expanded ? <path d="M9.5 3v3.5H13M9.5 6.5L14 2M6.5 13V9.5H3M6.5 9.5L2 14" /> : <path d="M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9" />}
  </svg>
);

const NOT_RUNNING = 'Resume the session to use the full screen';

const GHOSTS = [0, 1, 2, 3, 4, 5];
const NO_QUESTIONS: AskedQuestion[] = [];

export const shortcutLabel = (): string => (isMac() ? '⌘\\' : 'Ctrl+\\');

export function SchemePane({
  card, tab, onTab, onClose, expanded, onExpand, width, onWidth, min, max, stacked, snapshot, send, results, drafts, onDrafts, questions, onQuestions, hub, backgroundAi, onOpenSettings, reviewAsk,
  onDragStart, onDragEnd, onEscape, onResume,
}: SchemePaneProps) {
  const ids = useId();
  const tabs = availableTabs(card.control, snapshot);
  const shown = tabs.includes(tab) ? tab : tabs[0]!;
  const tabId = (entry: SchemeTab) => `${ids}-tab-${entry}`;
  const panelId = `${ids}-panel`;
  const limits = stacked ? { min: min ?? PANE_HEIGHT.min, max: max ?? 600 } : { min: min ?? PANE_WIDTH.min, max: max ?? PANE_WIDTH.max };

  const wantsReview = shown === 'review' && card.control.review === null;
  const reviewError = reviewAsk === undefined ? null
    : reviewAsk.requestId === null ? 'Not connected to the CodeRay core.'
      : (results.get(reviewAsk.requestId)?.error ?? (reviewAsk.unanswered ? 'The CodeRay core did not answer.' : null));

  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>, entry: SchemeTab) => {
    const at = tabs.indexOf(entry);
    const last = tabs.length - 1;
    const index = event.key === 'ArrowRight' ? (at === last ? 0 : at + 1)
      : event.key === 'ArrowLeft' ? (at === 0 ? last : at - 1)
        : event.key === 'Home' ? 0
          : event.key === 'End' ? last
            : null;
    if (index === null) return;
    event.preventDefault();
    onTab(tabs[index]!);
    (event.currentTarget.parentElement?.children[index] as HTMLElement | undefined)?.focus();
  };

  const toWork = () => {
    if (onEscape) onEscape();
    else hub.focus(card.id);
  };

  // The map tab whose view holds a selection: Esc goes on to the view, which clears it, before it leaves the pane.
  const held = useRef<SchemeTab | null>(null);
  const holds = useMemo(() => {
    const hold = (map: SchemeTab) => (on: boolean) => {
      if (on) held.current = map;
      else if (held.current === map) held.current = null;
    };
    return { overview: hold('overview'), c4: hold('c4') };
  }, []);

  // The first Esc anywhere in the pane hands the keyboard back to the terminal; fields inside stop their own Esc first.
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (held.current === shown) {
      const pane = event.currentTarget;
      // React Flow blurs a focused node on Esc: keep the keyboard in the pane for the Esc that leaves it.
      window.requestAnimationFrame(() => {
        if (!pane.contains(document.activeElement)) pane.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
      });
      return;
    }
    event.stopPropagation();
    event.preventDefault();
    toWork();
  };

  // A stopped card's terminal section holds the Resume bar, so only a running card gives the pane the whole screen.
  const running = isLive(card);
  const expandLabel = expanded ? 'Restore scheme' : 'Expand scheme';
  // A double-click on the header's own background does what the button does; the tabs and buttons keep their clicks.
  const expandButton = useRef<HTMLButtonElement>(null);
  const headDoubleClick = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    if (!running || target.closest('button, h2')) return;
    onExpand(!expanded);
    // The mouse leaves the focus on nothing; the button that now reads Restore gives Esc and Enter somewhere to start. Restoring gives it to the terminal.
    if (!expanded) expandButton.current?.focus();
  };
  const showTerminal = expanded ? () => onExpand(false) : undefined;

  const plan = shown === 'plan' ? card.control.plan : null;
  const review = shown === 'review' ? card.control.review : null;
  const [ownQuestions, setOwnQuestions] = useState<Record<string, AskedQuestion[]>>({});
  const asked = questions ?? (review ? (ownQuestions[review.id] ?? NO_QUESTIONS) : NO_QUESTIONS);
  const onAsked = onQuestions ?? ((next: AskedQuestion[]) => {
    if (review) setOwnQuestions((previous) => ({ ...previous, [review.id]: next }));
  });
  const map = shown === 'overview' || shown === 'c4';
  const dragging = useRef(false);
  const overlay = useMemo(() => (shown === 'c4' && snapshot ? overlayFor(card.control.plan, snapshot) : NO_PLAN_OVERLAY), [shown, card.control.plan, snapshot]);
  const rebuildOverview = () => void send({ type: 'map.overview' });
  // The heading names what the pane shows; the tabs name the view.
  const heading = plan?.title.trim() ? plan.title : review ? reviewHeading(review) : TAB_LABELS[shown];

  return (
    <aside
      className={['scheme', stacked && 'is-stacked', expanded && 'is-max'].filter(Boolean).join(' ')}
      style={expanded ? undefined : stacked ? { height: width } : { width }}
      aria-label="Scheme"
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      {!expanded && (
        <Splitter
          orientation={stacked ? 'horizontal' : 'vertical'}
          value={width}
          min={limits.min}
          max={limits.max}
          onChange={onWidth}
          label={stacked ? 'Scheme height' : 'Scheme width'}
          pane="after"
          onDragStart={() => {
            dragging.current = true;
            onDragStart?.();
          }}
          onDragEnd={(px) => {
            dragging.current = false;
            onDragEnd?.(px);
          }}
        />
      )}
      <div className="scheme-head" onDoubleClick={headDoubleClick}>
        <h2 className={review?.summary?.trim() ? 'scheme-title is-wrapping' : 'scheme-title'} title={heading}>{heading}</h2>
        <div className="scheme-tabs" role="tablist" aria-label="Scheme view">
          {tabs.map((entry) => (
            <button
              key={entry}
              id={tabId(entry)}
              type="button"
              role="tab"
              className="scheme-tab"
              aria-selected={entry === shown}
              aria-controls={panelId}
              tabIndex={entry === shown ? 0 : -1}
              onClick={() => onTab(entry)}
              onKeyDown={(event) => onTabKey(event, entry)}
            >
              {TAB_LABELS[entry]}
            </button>
          ))}
        </div>
        <button
          ref={expandButton}
          type="button"
          className={expanded ? 'scheme-expand is-max' : 'scheme-expand'}
          aria-label={expandLabel}
          title={!running ? NOT_RUNNING : expanded ? `${expandLabel} (Esc)` : expandLabel}
          disabled={!running}
          onClick={() => onExpand(!expanded)}
        >
          <ExpandIcon expanded={expanded} />
        </button>
        <button type="button" className="scheme-close" aria-label="Close scheme" title={`Close scheme (${shortcutLabel()})`} onClick={onClose}>
          <CloseIcon />
        </button>
      </div>
      <div id={panelId} role="tabpanel" aria-labelledby={tabId(shown)} className={plan || review || map ? 'scheme-body is-flush' : 'scheme-body'} tabIndex={-1}>
        {plan && (
          <PlanScheme
            key={`${plan.id}:${plan.revision}`}
            card={card}
            plan={plan}
            send={send}
            results={results}
            drafts={drafts}
            onDrafts={onDrafts}
            onDone={toWork}
            onResume={onResume}
            onShowTerminal={showTerminal}
          />
        )}
        {map && snapshot && (
          <ReactFlowProvider key={shown}>
            <div className="scheme-map">
              {shown === 'c4' ? snapshot.c4 && (
                <PlanOverlayContext.Provider value={overlay}>
                  <C4View snapshot={snapshot} model={snapshot.c4} dragging={dragging} onSelectionChange={holds.c4} />
                </PlanOverlayContext.Provider>
              ) : snapshot.overview && snapshot.overview.groups.length > 0 ? (
                <OverviewView snapshot={snapshot} overview={snapshot.overview} onRebuild={rebuildOverview} onSelectionChange={holds.overview} />
              ) : (
                <OverviewPending overview={snapshot.overview} backgroundAi={backgroundAi} onRebuild={rebuildOverview} onOpenSettings={onOpenSettings} />
              )}
            </div>
          </ReactFlowProvider>
        )}
        {review && <ReviewScheme card={card} review={review} send={send} results={results} onDone={toWork} onResume={onResume} onShowTerminal={showTerminal} questions={asked} onQuestions={onAsked} />}
        {wantsReview && (reviewError !== null ? (
          <div className="scheme-error">
            <p className="scheme-error-line" role="alert">{reviewError}</p>
            <button type="button" className="bsess-secondary" onClick={reviewAsk?.retry}>Try again</button>
          </div>
        ) : (
          <div className="scheme-wait" aria-busy="true">
            <p className="scheme-wait-line">Reading the real diff</p>
            <div className="scheme-ghosts" aria-hidden="true">
              {GHOSTS.map((ghost) => <span key={ghost} className="scheme-ghost" />)}
            </div>
          </div>
        ))}
      </div>
    </aside>
  );
}
