import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MAX_CARD_TITLE, type BackgroundAiStatus, type BoardClientMessage, type CardView, type ClientMessage, type EngineAccountsView, type MapSnapshot, type ModelInfo,
  type PlanNote,
} from '@ide/protocol';
import { modelLabel } from '../chat/chats';
import { storage } from '../layout/dom';
import {
  availableTabs, openingTab, PANE_HEIGHT, PANE_WIDTH, SchemePane, shortcutLabel, showsToggle, STACK_BELOW, STACK_WINDOW_BELOW, TERMINAL_MIN,
  type AskedQuestion, type SchemeMemory, type SchemeResult, type SchemeTab,
} from '../scheme/SchemePane';
import type { TerminalHub, TerminalTab } from '../terminal/terminal-hub';
import { accountName, AccountMenu, canSwitch, switchQuestion, type AccountChoice } from './AccountMenu';
import { ContextUse } from './BoardCard';
import { CardMenu, type MenuClose } from './CardMenu';
import { NameInput, type Via } from './ColumnHeader';
import { ConfirmDialog } from './ConfirmDialog';
import { deleteQuestion, ENGINE_NAMES, isLive, shownContext, statusChip, type ChipTone } from './board-model';
import './board.css';

export interface SessionViewProps {
  card: CardView;
  hub: TerminalHub;
  visible: boolean;
  send: (message: BoardClientMessage) => boolean;
  onBack: () => void;
  /** Restarts the card's CLI; the size is the terminal's, so the new process starts at the size on screen. Answers the id of the request sent, or null when none went out. */
  onRestart: (cardId: string, size: { cols: number; rows: number }) => string | null;
  /** How the session's permissions are set, in the Settings wording; shown for agent cards, empty (nothing shown) when the CLI's own settings apply. */
  permissionLabel: string;
  /** The hub's tab for the card's terminal (its id is the card id); a new tab, as after a resume or a reconnect, is attached again. */
  tab?: TerminalTab | null;
  /** The latest board.error; the one answering this view's resume or restart ends its wait and shows in the stopped bar. */
  error?: { requestId: string | null; message: string } | null;
  /** Each engine's accounts, for the header's account menu; without them the card can only name System. */
  accounts?: EngineAccountsView[];
  /** The model catalog, so the header names the model; without it the model shows as its id. */
  models?: ModelInfo[];
  /** The project's code map: the scheme pane's Overview and C4 tabs come from it. */
  snapshot?: MapSnapshot | null;
  /** Sends any message, such as the scheme pane's review requests and the keys Connect types. */
  sendAny?: (message: ClientMessage) => boolean;
  projectName?: string;
  /** The project root: the pane's size is kept per project. */
  root?: string;
  /** The answers to the pane's requests, by request id. */
  results?: ReadonlyMap<string, SchemeResult>;
  /** The notes drafted on the card's current plan, kept by the board while the card is closed. */
  drafts?: PlanNote[];
  onDrafts?: (notes: PlanNote[]) => void;
  /** The questions asked about the card's review: the board keeps them so they outlive the pane. */
  questions?: AskedQuestion[];
  onQuestions?: (questions: AskedQuestion[]) => void;
  backgroundAi?: BackgroundAiStatus;
  onOpenSettings?: () => void;
  /** Shows a line in the board's toast. */
  onNotice?: (text: string) => void;
  /** What the board kept of this card's pane; without it nothing on the card counts as new when it opens. */
  scheme?: SchemeMemory;
  onScheme?: (memory: SchemeMemory) => void;
  /** Bumped by the board's Cmd+\: each change opens or closes the pane. */
  schemeRequest?: number;
  /** Bumped by the board's Esc while this session's pane fills the screen: the terminal comes back instead of the session closing. */
  schemeRestore?: number;
  /** The owner is dragging the sessions panel's edge: the terminal keeps its size until the board fits it once, when the drag ends. */
  holdFit?: boolean;
}

// One cell of the hub's xterm (12.5px SF Mono, 1.6 line height, measured at 2x): the size a resumed session starts at, until its first fit.
const CELL_WIDTH = 7.5;
const CELL_HEIGHT = 24;
// A resume or restart the core never answers frees its button again after this long.
const RESUME_WAIT_MS = 10_000;
// Opening a stopped card resumes it only if the owner stays: running past a row on the way to another one starts nothing.
const OPEN_DWELL_MS = 250;
// A switch waits for the CLI to exit and its conversation to be copied: opencode's export and import may take up to a minute each.
const SWITCH_WAIT_MS = 150_000;
const REVIEW_WAIT_MS = 15_000;
// The title shrinks first in a narrow header, down to this many characters (fewer for a shorter title, so it leaves no gap).
const TITLE_MIN_CH = 8;

type Relaunch = 'board.session.resume' | 'board.session.restart';

const NO_RESULTS: ReadonlyMap<string, SchemeResult> = new Map();
const NO_DRAFTS: PlanNote[] = [];
const NO_QUESTIONS: AskedQuestion[] = [];
const NO_ACCOUNTS: EngineAccountsView[] = [];
const CHECKING: BackgroundAiStatus = { state: 'checking' };
const noop = () => undefined;
const notSent = () => false;
const NOT_CONNECTED = 'CodeRay tools are not connected to this agent. Plans will not show.';

const clamp = (value: number, min: number, max: number): number => Math.round(Math.min(Math.max(value, min), Math.max(min, max)));

function readSize(key: string): number | null {
  try {
    const value = Number(storage()?.getItem(key) ?? '');
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeSize(key: string, px: number): void {
  try {
    storage()?.setItem(key, String(px));
  } catch {
    // A store the browser blocks keeps the size for this view only.
  }
}

/** The header pill: a plan or review waiting for an answer names itself while the session runs. */
function headerChip(card: CardView): { text: string; tone: ChipTone } {
  const plan = card.control.plan?.status === 'pending' ? card.control.plan : null;
  const review = card.control.review?.status === 'pending' ? card.control.review : null;
  if (isLive(card) && plan && (!review || plan.proposedAt >= review.computedAt)) return { text: 'Needs you · plan ready', tone: 'needs-you' };
  if (isLive(card) && review) return { text: 'Needs you · review', tone: 'needs-you' };
  return statusChip(card);
}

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

const PaneIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5" /><path d="M9.5 3v10" /></svg>
);

const WarnIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" /><path d="M8 5v3.5M8 11h.01" /></svg>
);

const BranchIcon = () => (
  <svg className="bico small" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5.5" r="1.5" /><path d="M4.5 5v6M11.5 7c0 2.5-2 3-7 4" />
  </svg>
);

export function SessionView({
  card, hub, visible, send, onBack, onRestart, permissionLabel, tab, error, accounts = NO_ACCOUNTS, models, snapshot = null, sendAny, projectName, root, results, drafts, onDrafts, questions, onQuestions, backgroundAi,
  onOpenSettings, onNotice, scheme, onScheme, schemeRequest, schemeRestore, holdFit = false,
}: SessionViewProps) {
  const element = useRef<HTMLDivElement | null>(null);
  // The host as state too: the terminal's size is watched from the moment it is there.
  const [screenHost, setScreenHost] = useState<HTMLDivElement | null>(null);
  const hostRef = useCallback((node: HTMLDivElement | null) => {
    element.current = node;
    setScreenHost(node);
  }, []);
  const action = useRef<HTMLButtonElement>(null);
  const titleButton = useRef<HTMLButtonElement>(null);
  // The resume or restart waiting for the core, and why the last one failed.
  const [pending, setPending] = useState<{ requestId: string; type: Relaunch } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; point: { x: number; y: number } } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const refocusTitle = useRef(false);
  const [confirming, setConfirming] = useState(false);
  // The account menu, the switch it asks about first, and the switch waiting for the core with the label's width when it was sent.
  const accountButton = useRef<HTMLButtonElement>(null);
  const [accountMenu, setAccountMenu] = useState<HTMLElement | null>(null);
  const [switchAsk, setSwitchAsk] = useState<{ choice: AccountChoice; title: string; body: string } | null>(null);
  const [switching, setSwitching] = useState<{ requestId: string; width: number } | null>(null);
  const resumable = card.resumable ?? card.engineSessionId !== null;
  const { id } = card;
  const stopped = !isLive(card);
  const live = useRef({ visible, stopped, send, holdFit, hidden: false });
  // What opening a stopped card does by itself: a resumable agent resumes, which brings its conversation back. A shell does not start again, as that
  // would wipe the screen of the one that exited; a failed card waits for the owner too.
  const autoOpen: Relaunch | null = card.status === 'stopped' && card.engine !== 'shell' && resumable ? 'board.session.resume' : null;
  const opening = useRef<{ type: Relaunch | null; relaunch: (type: Relaunch) => () => void } | null>(null);
  // A card the owner has watched stop (the Stop button, the CLI exiting, the core restarting under the open view) stays stopped when its project is
  // shown again; it is cleared when the card runs. One that stopped out of sight is resumed when it is shown.
  const watchedStop = useRef(false);
  const lastStatus = useRef(card.status);
  useEffect(() => {
    const before = lastStatus.current;
    lastStatus.current = card.status;
    const ended = card.status === 'stopped' || card.status === 'failed';
    if (!ended) watchedStop.current = false;
    else if (visible && before !== 'stopped' && before !== 'failed') watchedStop.current = true;
  }, [card.status, visible]);
  // How many times the terminal has been attached, and the count when Resume or Start again was pressed: the session it starts takes the
  // focus once its new terminal is attached and the card runs, whichever comes first.
  const attaches = useRef(0);
  const focusAfter = useRef<number | null>(null);
  // The first terminal the view attaches takes the focus; a later one only after this view's own Resume, Start again, switch or restart: one from
  // another place (the panel restarting the open card) leaves the focus where the owner is.
  const opened = useRef(false);
  // The restart this view asked for, until its new terminal attaches or the core refuses it.
  const restarting = useRef<string | null>(null);

  // The scheme pane: open or not, its last tab, and the plan and review it has already shown.
  const { control } = card;
  const agent = showsToggle(card, snapshot);
  const tabs = availableTabs(control, snapshot);
  const [open, setOpen] = useState(scheme?.open ?? false);
  // The pane fills the whole body, the terminal hidden behind it; a stopped card's terminal section holds the Resume bar, so it never does then.
  const [expanded, setExpanded] = useState(scheme?.expanded ?? false);
  const full = open && showsToggle(card, snapshot) && expanded && !stopped;
  live.current = { visible, stopped, send, holdFit, hidden: full };
  const [lastTab, setLastTab] = useState<SchemeTab | null>(scheme?.tab ?? null);
  const shownTab = openingTab(control, tabs, lastTab);
  const planAt = control.plan?.proposedAt ?? null;
  const reviewAt = control.review?.computedAt ?? null;
  const seen = useRef(scheme ? { plan: scheme.plan, review: scheme.review } : { plan: planAt, review: reviewAt });
  const [announced, setAnnounced] = useState({ text: '', count: 0 });
  // The pane takes the focus only when the owner opened it from the keyboard.
  const focusPane = useRef(false);

  // The body's size decides the split: side by side, or the pane under the terminal.
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const bodyNode = useCallback((node: HTMLDivElement | null) => {
    bodyRef.current = node;
    setBody(node);
  }, []);
  const [bodySize, setBodySize] = useState<{ width: number; height: number } | null>(null);
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  const stacked = (bodySize !== null && bodySize.width < STACK_BELOW) || windowWidth < STACK_WINDOW_BELOW;
  const sizeKey = (axis: 'width' | 'height') => `coderay.scheme.${axis}.${root ?? projectName ?? ''}`;
  const [paneWidth, setPaneWidth] = useState(() => readSize(sizeKey('width')));
  const [paneHeight, setPaneHeight] = useState(() => readSize(sizeKey('height')));
  const limits = stacked
    ? { min: PANE_HEIGHT.min, max: Math.max(PANE_HEIGHT.min, (bodySize?.height ?? 800) - TERMINAL_MIN.height) }
    : { min: PANE_WIDTH.min, max: Math.max(PANE_WIDTH.min, Math.min(PANE_WIDTH.max, (bodySize?.width ?? 1280) - TERMINAL_MIN.width)) };
  const preferred = stacked ? (paneHeight ?? (bodySize?.height ?? 720) * PANE_HEIGHT.share) : (paneWidth ?? (bodySize?.width ?? 1280) * PANE_WIDTH.share);
  const paneSize = clamp(preferred, limits.min, limits.max);
  // A pointer drag moves the pane as it goes; the terminal keeps its size and the size is stored once, when the drag ends.
  const dragging = useRef(false);
  const resizePane = (px: number) => {
    if (stacked) setPaneHeight(px);
    else setPaneWidth(px);
    if (!dragging.current) writeSize(sizeKey(stacked ? 'height' : 'width'), px);
  };
  const dragStart = () => {
    dragging.current = true;
  };
  const dragEnd = (px: number | null) => {
    if (px === null) {
      dragging.current = false;
      return;
    }
    writeSize(sizeKey(stacked ? 'height' : 'width'), px);
    hub.fit(id);
    // The resize the last move caused reaches the terminal's observer a frame later: the fit above has already taken it.
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
      dragging.current = false;
    }));
  };

  useEffect(() => {
    if (!body) return;
    const observer = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1]?.contentRect;
      if (!box) return;
      setBodySize((previous) => (previous?.width === box.width && previous.height === box.height ? previous : { width: box.width, height: box.height }));
    });
    observer.observe(body);
    return () => observer.disconnect();
  }, [body]);

  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Each change of the card's status is said once; a plan or review that comes with it says so instead, below.
  const spokenStatus = useRef(card.status);
  useEffect(() => {
    if (card.status === spokenStatus.current) return;
    spokenStatus.current = card.status;
    if (card.status === 'unread') return;
    setAnnounced((previous) => ({ text: statusChip(card).text, count: previous.count + 1 }));
  }, [card.status]);

  // A plan or review that arrives opens the pane on it and says so, without taking the focus; what the owner closed stays closed until the next one.
  useEffect(() => {
    const newPlan = planAt !== null && planAt !== seen.current.plan;
    const newReview = reviewAt !== null && reviewAt !== seen.current.review;
    seen.current = { plan: planAt, review: reviewAt };
    if (!agent || (!newPlan && !newReview)) return;
    const review = newReview && (!newPlan || reviewAt >= planAt);
    setLastTab(review ? 'review' : 'plan');
    setOpen(true);
    setAnnounced((previous) => ({ text: review ? 'Review ready' : 'Plan ready', count: previous.count + 1 }));
  }, [planAt, reviewAt, agent]);

  const reportScheme = useRef(onScheme);
  reportScheme.current = onScheme;
  useEffect(() => {
    reportScheme.current?.({ open, expanded, tab: lastTab, plan: planAt, review: reviewAt });
  }, [open, expanded, lastTab, planAt, reviewAt]);

  useEffect(() => {
    if (stopped) setExpanded(false);
  }, [stopped]);

  // The terminal comes back from hidden: it is fitted once, and takes the focus when the owner asked for the restore (Esc, the button, closing the pane).
  const wasFull = useRef(full);
  const focusRestored = useRef(false);
  useEffect(() => {
    if (wasFull.current === full) return;
    wasFull.current = full;
    if (full) return;
    hub.fit(id);
    if (focusRestored.current) {
      focusRestored.current = false;
      focusWork();
    }
  }, [full, id, hub]);

  const focusWork = () => {
    if (live.current.stopped) action.current?.focus();
    else hub.focus(id);
  };
  // The size a new process starts at is the terminal's last real one: a hidden terminal measures nothing.
  const lastSize = useRef<{ cols: number; rows: number } | null>(null);
  const terminalSize = () => {
    const host = element.current;
    if (host && host.clientWidth > 0 && host.clientHeight > 0) lastSize.current = sizeOf(host);
    return lastSize.current ?? sizeOf(host);
  };
  const closePane = () => {
    // A pane closed while its splitter is dragged keeps the size it was dragged to.
    if (dragging.current) {
      writeSize(sizeKey(stacked ? 'height' : 'width'), paneSize);
      dragging.current = false;
    }
    setOpen(false);
    setExpanded(false);
    // An expanded pane hides the terminal until it has rendered again: the focus follows then.
    if (full) focusRestored.current = true;
    else focusWork();
  };
  const expandPane = (next: boolean) => {
    if (next) terminalSize();
    else focusRestored.current = true;
    setAnnounced((previous) => ({ text: next ? 'Scheme fills the screen' : 'Terminal shown', count: previous.count + 1 }));
    setExpanded(next);
  };
  const togglePane = (fromKeyboard: boolean) => {
    if (open) {
      closePane();
      return;
    }
    focusPane.current = fromKeyboard;
    setOpen(true);
  };
  const toggleRef = useRef(togglePane);
  toggleRef.current = togglePane;
  const lastRestore = useRef(schemeRestore);
  useEffect(() => {
    if (schemeRestore === lastRestore.current) return;
    lastRestore.current = schemeRestore;
    if (live.current.hidden) expandPane(false);
  }, [schemeRestore]);
  const lastRequest = useRef(schemeRequest);
  useEffect(() => {
    if (schemeRequest === lastRequest.current) return;
    lastRequest.current = schemeRequest;
    if (agent) toggleRef.current(true);
  }, [schemeRequest, agent]);

  useEffect(() => {
    if (!open || !focusPane.current || !body) return;
    focusPane.current = false;
    const frame = window.requestAnimationFrame(() => body.querySelector<HTMLElement>('.scheme [role="tab"][aria-selected="true"]')?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [open, body]);

  // Review is always offered: shown without a review, the pane asks the core for one each time it is shown that way.
  const wantsReview = open && agent && shownTab === 'review' && control.review === null;
  const [reviewAsk, setReviewAsk] = useState<{ requestId: string | null; unanswered: boolean } | null>(null);
  const asking = useRef(false);
  const askReview = () => {
    const requestId = crypto.randomUUID();
    const sent = (sendAny ?? notSent)({ type: 'board.review.refresh', requestId, cardId: id });
    setReviewAsk({ requestId: sent ? requestId : null, unanswered: false });
  };
  const askReviewRef = useRef(askReview);
  askReviewRef.current = askReview;
  useEffect(() => {
    if (!wantsReview) {
      asking.current = false;
      setReviewAsk(null);
      return;
    }
    // StrictMode runs the effect twice on mount: one question is enough.
    if (asking.current) return;
    asking.current = true;
    askReviewRef.current();
  }, [wantsReview]);
  // A question the core never answers ends the wait with an error, so the pane is never left loading for good.
  const waitingFor = reviewAsk && !reviewAsk.unanswered && reviewAsk.requestId !== null && !(results ?? NO_RESULTS).has(reviewAsk.requestId) ? reviewAsk.requestId : null;
  useEffect(() => {
    if (waitingFor === null) return;
    const timer = setTimeout(() => setReviewAsk((current) => (current?.requestId === waitingFor ? { ...current, unanswered: true } : current)), REVIEW_WAIT_MS);
    return () => clearTimeout(timer);
  }, [waitingFor]);

  // Connect asks the CLI to show its MCP servers: claude takes /mcp at its prompt (the owner presses Enter); the others are set up in their own config.
  const connect = () => {
    if (card.engine === 'claude') {
      (sendAny ?? notSent)({ type: 'terminal.input', id, data: '/mcp' });
      hub.focus(id);
    } else {
      onNotice?.(`Check the MCP settings in ${ENGINE_NAMES[card.engine]}`);
    }
  };

  useEffect(() => {
    const host = element.current;
    if (!host || !hub.attach(id, host)) return;
    attaches.current += 1;
    const first = !opened.current;
    opened.current = true;
    if (restarting.current !== null) {
      restarting.current = null;
      setAnnounced((previous) => ({ text: '', count: previous.count + 1 }));
    }
    if (live.current.visible && !live.current.stopped && (first || focusAfter.current !== null)) {
      focusAfter.current = null;
      hub.focus(id);
    }
  }, [id, tab, hub]);

  // A restart the core refused ends its wait and gives the focus back to where the menu came from; the board's toast says why.
  useEffect(() => {
    if (restarting.current === null || error?.requestId !== restarting.current) return;
    restarting.current = null;
    focusAfter.current = null;
    setAnnounced((previous) => ({ text: '', count: previous.count + 1 }));
    titleButton.current?.focus();
  }, [error]);

  useEffect(() => {
    if (!visible || stopped || focusAfter.current === null || attaches.current <= focusAfter.current) return;
    focusAfter.current = null;
    hub.focus(id);
  }, [visible, stopped, tab, id, hub]);

  useEffect(() => {
    if (!screenHost) return;
    const observer = new ResizeObserver(() => {
      terminalSize();
      if (!dragging.current && !live.current.holdFit && !live.current.hidden) hub.fit(id);
    });
    observer.observe(screenHost);
    return () => observer.disconnect();
  }, [screenHost, id, hub]);

  // The stopped bar takes rows from the terminal and gives them back on resume.
  useEffect(() => {
    if (!live.current.hidden) hub.fit(id);
  }, [stopped, id, hub]);

  // On open the next step takes focus: the terminal, or the Resume / Start again button of a stopped card. A card that stops while shown keeps
  // the focus where it is, so typing that runs past the exit cannot press the button.
  useEffect(() => {
    if (!visible) return;
    const settle = setTimeout(() => {
      // The terminal is hidden and cannot take the keyboard: the pane's selected tab does.
      if (live.current.hidden) {
        bodyRef.current?.querySelector<HTMLElement>('.scheme [role="tab"][aria-selected="true"]')?.focus();
        return;
      }
      hub.fit(id);
      if (live.current.stopped) action.current?.focus();
      else hub.focus(id);
    }, 0);
    // Only an opening resumes, once the owner has stayed: a card that stops while it is shown keeps its bar, and a refused resume is not asked again.
    const resume = setTimeout(() => {
      if (opening.current?.type && !watchedStop.current) opening.current.relaunch(opening.current.type)();
    }, OPEN_DWELL_MS);
    return () => {
      clearTimeout(settle);
      clearTimeout(resume);
    };
  }, [visible, id, hub]);

  useEffect(() => {
    if (visible && card.status === 'unread') live.current.send({ type: 'board.card.seen', cardId: id });
  }, [visible, id, card.status]);

  useEffect(() => {
    setPending(null);
    setFailure(null);
  }, [card.status, id]);

  useEffect(() => {
    if (pending === null || !error || error.requestId !== pending.requestId) return;
    setPending(null);
    setFailure(error.message);
  }, [error, pending]);

  useEffect(() => {
    if (pending === null) return;
    const timer = setTimeout(() => setPending(null), RESUME_WAIT_MS);
    return () => clearTimeout(timer);
  }, [pending]);

  // A switch ends when the card runs under the new account, or with the refusal that answers it; the toast tells why.
  useEffect(() => {
    setSwitching(null);
  }, [card.accountId, id]);

  useEffect(() => {
    if (switching !== null && error?.requestId === switching.requestId) setSwitching(null);
  }, [error, switching]);

  useEffect(() => {
    if (switching === null) return;
    const timer = setTimeout(() => setSwitching(null), SWITCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [switching]);

  const switchTo = (choice: AccountChoice) => {
    const requestId = crypto.randomUUID();
    setSwitching({ requestId, width: accountButton.current?.getBoundingClientRect().width ?? 0 });
    setAnnounced((previous) => ({ text: 'Switching account…', count: previous.count + 1 }));
    focusAfter.current = attaches.current;
    send({ type: 'board.session.switch-account', requestId, cardId: id, accountId: choice.id, ...terminalSize() });
  };

  const pickAccount = (choice: AccountChoice) => {
    if (choice.id === card.accountId || switching !== null) {
      accountButton.current?.focus();
      return;
    }
    const question = switchQuestion(card, choice);
    if (question) setSwitchAsk({ choice, ...question });
    else switchTo(choice);
  };

  const closeAccountMenu = (reason: MenuClose) => {
    setAccountMenu(null);
    if (reason === 'escape' || reason === 'tab') accountButton.current?.focus();
  };

  const relaunch = (type: Relaunch) => () => {
    if (pending !== null) return;
    const requestId = crypto.randomUUID();
    setFailure(null);
    // A core that is not connected takes nothing: the bar must not wait for an answer that cannot come.
    if (!send({ type, requestId, cardId: id, ...terminalSize() })) return;
    setPending({ requestId, type });
    focusAfter.current = attaches.current;
  };

  opening.current = { type: autoOpen, relaunch };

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

  // The bar's primary button takes the focus when a stopped card opens; a failed card that can resume also offers a fresh start.
  const relaunchButton = (type: Relaunch, label: string, primary: boolean) => {
    const busy = pending?.type === type;
    return (
      <button
        ref={primary ? action : undefined}
        type="button"
        className={`${primary ? 'bsess-primary' : 'bsess-secondary'}${busy ? ' is-loading' : ''}`}
        aria-label={label}
        aria-busy={busy}
        onClick={relaunch(type)}
      >
        <span className="bsess-label">{label}</span>
        {busy && <span className="bspin" aria-hidden="true" />}
      </button>
    );
  };

  const chip = headerChip(card);
  const context = shownContext(card);
  const branch = card.workdir?.branch ?? null;
  const engine = ENGINE_NAMES[card.engine];
  const keys = shortcutLabel();
  const account = accountName(card, accounts);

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
          <h2 className="bsess-title" style={{ minWidth: `${Math.min(card.title.length, TITLE_MIN_CH)}ch` }}>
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
              {card.color && <span className="tag-dot" data-tag={card.color} aria-hidden="true" />}
              <span className="bsess-title-text">{card.title}</span>
              <ChevronIcon />
            </button>
          </h2>
        )}
        <span className={`bchip ${chip.tone} bsess-chip`}>
          <span className={`bdot ${chip.tone}`} aria-hidden="true" />
          {chip.text}
        </span>
        <div className="bsess-right">
          <div className="bsess-meta">
            <span>{card.model ? `${engine} · ${modelLabel(card.model, models)}` : engine}</span>
            {card.engine !== 'shell' && (
              <button
                ref={accountButton}
                type="button"
                className={switching ? 'bsess-account is-switching' : 'bsess-account'}
                aria-haspopup="menu"
                aria-expanded={accountMenu !== null}
                aria-busy={switching !== null}
                data-menu-anchor=""
                title={switching ? 'Switching account…' : `Account: ${account}`}
                style={switching && switching.width > 0 ? { minWidth: switching.width } : undefined}
                onClick={(event) => {
                  if (switching) return;
                  setAccountMenu(accountMenu ? null : event.currentTarget);
                }}
              >
                <span className="bsess-account-name">{account}</span>
                {switching ? <span className="bsess-account-spin" aria-hidden="true" /> : <ChevronIcon />}
              </button>
            )}
            {(agent || context !== null) && <span className="bsess-slot bsess-slot-context">{context !== null && <ContextUse context={context} />}</span>}
            {agent && permissionLabel !== '' && <span className="bsess-permission" title={`Permissions: ${permissionLabel}`}>{permissionLabel}</span>}
            {(agent || branch) && (
              <span className="bsess-slot bsess-slot-branch">
                {branch && (
                  <span className="bsess-branch" title={branch}>
                    <BranchIcon />
                    <span className="bmono">{branch}</span>
                  </span>
                )}
              </span>
            )}
          </div>
          {agent && (
            <button
              type="button"
              className="bsess-toggle"
              aria-pressed={open}
              aria-keyshortcuts={keys.startsWith('⌘') ? 'Meta+Backslash' : 'Control+Backslash'}
              title={`${open ? 'Hide' : 'Show'} the scheme (${keys})`}
              onClick={(event) => togglePane(event.detail === 0)}
            >
              <PaneIcon />
              Scheme
            </button>
          )}
        </div>
      </header>
      {control.mcpConnected === false && !stopped && (
        <div className="bsess-mcp" role="status">
          <WarnIcon />
          <span className="bsess-mcp-text">{NOT_CONNECTED}</span>
          <button type="button" className="bsess-small" onClick={connect}>Connect</button>
        </div>
      )}
      <div ref={bodyNode} className={['bsess-body', open && agent && stacked && 'is-stacked', full && 'is-scheme-max'].filter(Boolean).join(' ')}>
        <section className={stopped ? 'bsess-term is-stopped' : 'bsess-term'} aria-label="Terminal">
          <div className={stopped ? 'bsess-screen is-stopped' : 'bsess-screen'}>
            <div key={id} ref={hostRef} className="bsess-host" onMouseDown={() => hub.focus(id)} />
          </div>
          {stopped && switching === null && (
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
              <div className="bsess-actions">
                {resumable && card.status === 'failed' && relaunchButton('board.session.restart', 'Start again', false)}
                {resumable ? relaunchButton('board.session.resume', 'Resume', true) : relaunchButton('board.session.restart', 'Start again', true)}
              </div>
            </div>
          )}
        </section>
        {open && agent && (
          <SchemePane
            card={card}
            tab={shownTab}
            onTab={setLastTab}
            onClose={closePane}
            expanded={full}
            onExpand={expandPane}
            width={paneSize}
            onWidth={resizePane}
            min={limits.min}
            max={limits.max}
            stacked={stacked}
            snapshot={snapshot}
            send={sendAny ?? notSent}
            results={results ?? NO_RESULTS}
            drafts={drafts ?? NO_DRAFTS}
            onDrafts={onDrafts ?? noop}
            questions={questions ?? NO_QUESTIONS}
            onQuestions={onQuestions ?? noop}
            hub={hub}
            backgroundAi={backgroundAi ?? CHECKING}
            onOpenSettings={onOpenSettings ?? noop}
            reviewAsk={wantsReview && reviewAsk ? { ...reviewAsk, retry: askReview } : undefined}
            onDragStart={dragStart}
            onDragEnd={dragEnd}
            onEscape={() => (full ? expandPane(false) : focusWork())}
            onResume={relaunch('board.session.resume')}
          />
        )}
      </div>
      <div className="bsess-live" aria-live="polite">
        <span key={announced.count}>{announced.text}</span>
      </div>
      {menu && (
        <CardMenu
          card={card}
          anchor={menu.anchor}
          point={menu.point}
          onRename={() => setRenaming(true)}
          onRestart={() => {
            const requestId = onRestart(id, terminalSize());
            if (requestId === null) {
              titleButton.current?.focus();
              return;
            }
            restarting.current = requestId;
            focusAfter.current = attaches.current;
            setAnnounced((previous) => ({ text: 'Restarting…', count: previous.count + 1 }));
          }}
          onStop={() => {
            send({ type: 'board.session.stop', cardId: id });
            titleButton.current?.focus();
          }}
          onSwitchAccount={canSwitch(card, accounts) ? () => setAccountMenu(accountButton.current) : undefined}
          onColor={(color) => {
            send({ type: 'board.card.color', cardId: id, color });
            titleButton.current?.focus();
          }}
          onDelete={() => setConfirming(true)}
          onClose={closeMenu}
        />
      )}
      {accountMenu && <AccountMenu card={card} accounts={accounts} anchor={accountMenu} onPick={pickAccount} onClose={closeAccountMenu} />}
      {switchAsk && (
        <ConfirmDialog
          title={switchAsk.title}
          body={switchAsk.body}
          confirm="Switch"
          onConfirm={() => {
            setSwitchAsk(null);
            switchTo(switchAsk.choice);
          }}
          onCancel={() => {
            setSwitchAsk(null);
            accountButton.current?.focus();
          }}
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
