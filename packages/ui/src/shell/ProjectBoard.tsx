import { ReactFlowProvider } from '@xyflow/react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type {
  BackgroundAiChoice, BackgroundAiStatus, BoardClientMessage, BoardView, CardView, ClientMessage, EngineAccountsView, EngineStatus, GitStatus, HubProject,
  LaunchSettingsView, LimitWindow, MapSnapshot, McpServerState, ModelInfo, PermissionChoice, PlanNote, SettingsView,
} from '@ide/protocol';
import { BoardScreen } from '../board/BoardScreen';
import { withProductTitles } from '../board/board-model';
import { loadLastPick, NewSessionDialog, saveLastPick, type SessionPick } from '../board/NewSessionDialog';
import { SessionView } from '../board/SessionView';
import { C4View } from '../c4/C4View';
import { storage, typing } from '../layout/dom';
import { connect, fitsFrame, type Connection, type ConnectionStatus } from '../net/socket';
import { Onboarding } from '../onboarding/Onboarding';
import { OverviewPending, OverviewView } from '../overview/OverviewView';
import { IDLE, type ProjectStatus } from '../project/project-status';
import { isMac } from '../project/shortcuts';
import { freshMemory, showsToggle, type AskedQuestion, type SchemeMemory, type SchemeResult } from '../scheme/SchemePane';
import { Splitter } from '../scheme/Splitter';
import type { ProviderList } from '../settings/accounts';
import type { CategoryId } from '../settings/categories';
import { PERMISSIONS } from '../settings/SessionsBlock';
import { SettingsPanel, type SettingsResult } from '../settings/SettingsPanel';
import { TerminalHub, type TerminalTab } from '../terminal/terminal-hub';
import type { ProjectViewMode } from './project-views';
import { ConnectionPill, SessionPanel } from './SessionPanel';
import { PANEL_WIDTH, useSessionPanelLayout } from './session-panel-layout';
import './shell.css';

export interface ProjectBoardProps {
  project: HubProject;
  token: string;
  // Where the project core listens; the page's own address when it is the core serving this page.
  url?: string;
  active: boolean;
  // Bumped by the sidebar's gear; only the shown project opens its settings.
  settingsRequest: number;
  /** A session the palette asked to open: the project it belongs to opens it; `seq` tells a repeated request from the last one. */
  openRequest?: OpenRequest | null;
  /** Every card on this project's board, each time the titles change. */
  onCards?: (id: string, cards: { cardId: string; title: string }[]) => void;
  onBadge: (id: string, count: number) => void;
  /** The titles of the cards in `working` or `needs-you`, each time that set changes. */
  onBusy: (id: string, titles: string[]) => void;
  onStatus: (id: string, status: ProjectStatus) => void;
  /** Settings items waiting for a review (unapproved servers, external edits). */
  onReview: (id: string, count: number) => void;
  onLimits: (id: string, limits: LimitWindow[]) => void;
}

export interface OpenRequest {
  projectId: string;
  cardId: string;
  seq: number;
}

type BoardError = { requestId: string | null; message: string };

const permissionLabel = (choice: PermissionChoice): string => (choice === 'cli' ? '' : PERMISSIONS.find((option) => option.value === choice)?.label ?? choice);
// Until a terminal has been fitted, a new session starts at about the size of a board session on a laptop screen.
const START_SIZE = { cols: 120, rows: 32 };
const NOTICE_MS = 10_000;
const NO_LAUNCH: LaunchSettingsView = { ide: {}, project: {}, effective: { permission: 'cli', defaultAccounts: {}, hiddenEngines: [] } };
const NO_LIMITS: LimitWindow[] = [];
const NO_NOTES: PlanNote[] = [];
const NO_QUESTIONS: AskedQuestion[] = [];
const NO_ACCOUNTS: EngineAccountsView[] = [];
const CHECKING: BackgroundAiStatus = { state: 'checking' };
// The answers the scheme pane waits on are looked up by request id; older ones are dropped past this many.
const MAX_RESULTS = 100;

const sameMemory = (a: SchemeMemory | undefined, b: SchemeMemory): boolean =>
  a !== undefined && a.open === b.open && a.expanded === b.expanded && a.tab === b.tab && a.plan === b.plan && a.review === b.review;

function withResult(results: ReadonlyMap<string, SchemeResult>, requestId: string, result: SchemeResult): ReadonlyMap<string, SchemeResult> {
  const next = new Map(results);
  next.set(requestId, result);
  for (const key of next.keys()) {
    if (next.size <= MAX_RESULTS) break;
    next.delete(key);
  }
  return next;
}

const sameLimits = (a: LimitWindow[], b: LimitWindow[]): boolean => a.length === b.length && JSON.stringify(a) === JSON.stringify(b);

const cardsOf = (board: BoardView | null): CardView[] =>
  board ? board.columns.flatMap((column) => column.cardIds.flatMap((id) => (board.cards[id] ? [board.cards[id]] : []))) : [];

function statusFrom(connection: ConnectionStatus, cards: CardView[]): ProjectStatus {
  if (connection === 'closed') return { kind: 'error', line: 'The CodeRay core is not reachable' };
  const needs = cards.filter((card) => card.status === 'needs-you');
  if (needs.length > 0) return { kind: 'attention', line: needs.length === 1 ? needs[0]!.title : `${needs.length} sessions need you` };
  const failed = cards.filter((card) => card.status === 'failed');
  if (failed.length > 0) return { kind: 'failed', line: failed.length === 1 ? `${failed[0]!.title} failed to start` : `${failed.length} sessions failed to start` };
  const working = cards.filter((card) => card.status === 'working');
  if (working.length > 0) return { kind: 'working', line: working.length === 1 ? working[0]!.title : `${working.length} sessions working` };
  const unread = cards.filter((card) => card.status === 'unread');
  if (unread.length > 0) return { kind: 'unread', line: unread.length === 1 ? `${unread[0]!.title} finished` : `${unread.length} sessions finished` };
  return IDLE;
}

export function ProjectBoard({ project, token, url, active, settingsRequest, openRequest = null, onCards, onBadge, onBusy, onStatus, onReview, onLimits }: ProjectBoardProps) {
  const [connection, setConnection] = useState<ConnectionStatus>('connecting');
  const [board, setBoard] = useState<BoardView | null>(null);
  const [launch, setLaunch] = useState<LaunchSettingsView | null>(null);
  const [snapshot, setSnapshot] = useState<MapSnapshot | null>(null);
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [engines, setEngines] = useState<EngineStatus[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerState[]>([]);
  const [limits, setLimits] = useState<LimitWindow[]>([]);
  const [settings, setSettings] = useState<SettingsView | null>(null);
  // The first-run screen trusts only a snapshot read while this project is shown: another project's window may have answered it.
  const [settingsFresh, setSettingsFresh] = useState(false);
  const [answered, setAnswered] = useState(false);
  const [settingsResult, setSettingsResult] = useState<SettingsResult | null>(null);
  const [providers, setProviders] = useState<Record<string, ProviderList>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsCategory, setSettingsCategory] = useState<CategoryId | undefined>(undefined);
  const [tabs, setTabs] = useState<TerminalTab[]>([]);
  const [view, setView] = useState<ProjectViewMode>('board');
  const [openId, setOpenId] = useState<string | null>(null);
  const [newIn, setNewIn] = useState<string | null>(null);
  const [error, setError] = useState<BoardError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The scheme pane's state that outlives an open card: answers by request id, note drafts per plan revision, questions per review, and each
  // card's pane.
  const [results, setResults] = useState<ReadonlyMap<string, SchemeResult>>(() => new Map());
  const [drafts, setDrafts] = useState<Record<string, PlanNote[]>>({});
  const [questions, setQuestions] = useState<Record<string, AskedQuestion[]>>({});
  const [schemes, setSchemes] = useState<Record<string, SchemeMemory>>({});
  const [schemeRequest, setSchemeRequest] = useState(0);
  const [schemeRestore, setSchemeRestore] = useState(0);
  const link = useRef<Connection | null>(null);
  const sendRef = useRef<(message: ClientMessage) => boolean>(() => false);
  const hub = useMemo(() => new TerminalHub((message) => sendRef.current(message), setTabs), []);
  useEffect(() => () => hub.dispose(), [hub]);
  const size = useRef(START_SIZE);
  // Sessions this window asked for: the card each one starts opens.
  const starts = useRef(new Set<string>());
  // Launch settings saves sent from the settings panel, which shows their errors itself.
  const saves = useRef(new Set<string>());
  // Account switches this window asked for: a failed one leaves the session running, so it is told in the toast, not the stopped bar.
  const switches = useRef(new Set<string>());
  // Restarts of a running session, by request id, with the card each restarts: a refused one is told in the toast, whether or not a session is
  // open, and a card has one at a time.
  const restarts = useRef(new Map<string, string>());
  const live = useRef({ active, openId, settingsOpen, dialogOpen: newIn !== null });
  live.current = { active, openId, settingsOpen, dialogOpen: newIn !== null };
  const boardRef = useRef<HTMLDivElement>(null);
  // The card, or with '' the board, that takes the focus once a session view has closed.
  const focusCard = useRef<string | null>(null);
  const ids = useId();
  const layout = useSessionPanelLayout();
  // The panel's edge being dragged: its width here only, until the drag ends, and the terminal keeps its size meanwhile (a little past the end, for
  // the layout change the last move still has to report).
  const [panelDrag, setPanelDrag] = useState<number | null>(null);
  const [panelHeld, setPanelHeld] = useState(false);
  const panelDragging = useRef(false);

  const showError = useCallback((next: BoardError) => {
    setError(next);
    const id = next.requestId;
    if (id !== null && saves.current.delete(id) && live.current.settingsOpen) return;
    if (id !== null && (switches.current.delete(id) || restarts.current.delete(id))) {
      setNotice(next.message);
      return;
    }
    const mine = id !== null && starts.current.has(id);
    if (id !== null) starts.current.delete(id);
    // A resume's or restart's failure belongs to the open session's stopped bar; the rest show over the board.
    if (mine || id === null || live.current.openId === null) setNotice(next.message);
  }, []);

  // A patch repeats the limits more often than they change; the same windows keep the same array.
  const keepLimits = useCallback((next: LimitWindow[] | undefined) => {
    setLimits((previous) => (sameLimits(previous, next ?? NO_LIMITS) ? previous : (next ?? NO_LIMITS)));
  }, []);

  useEffect(() => {
    const current = connect(token, (message) => {
      switch (message.type) {
        case 'board.snapshot':
          setBoard(withProductTitles(message.board));
          break;
        case 'launch.settings':
          setLaunch(message.view);
          break;
        case 'board.session.started':
          switches.current.delete(message.requestId);
          restarts.current.delete(message.requestId);
          if (starts.current.delete(message.requestId)) {
            setOpenId(message.cardId);
            setView('board');
          }
          break;
        case 'board.error':
          showError({ requestId: message.requestId, message: message.message });
          break;
        case 'board.control.result':
          setResults((previous) => withResult(previous, message.requestId, { error: message.error }));
          break;
        case 'board.review.result':
          setResults((previous) => withResult(previous, message.requestId, message.diff ? { error: message.error, diff: message.diff } : { error: message.error }));
          break;
        case 'error':
          setNotice(message.message);
          break;
        case 'map.snapshot':
          setSnapshot(message.snapshot);
          break;
        case 'git.snapshot':
          setGitStatus(message.status);
          break;
        case 'session.snapshot':
          setMcpServers(message.state.mcpServers);
          keepLimits(message.state.usage.limits);
          break;
        case 'session.patch':
          if (message.patch.mcpServers) setMcpServers(message.patch.mcpServers);
          if (message.patch.usage) keepLimits(message.patch.usage.limits);
          break;
        case 'settings.snapshot':
          setSettings(message.settings);
          setSettingsFresh(live.current.active);
          if (message.settings.backgroundAi.onboarded) setAnswered(false);
          break;
        case 'settings.result':
          setSettingsResult({ requestId: message.requestId, error: message.error });
          break;
        case 'settings.providers': {
          const { id, providers: list, loginCommand, error: failure } = message;
          setProviders((lists) => ({ ...lists, [id]: { loading: false, providers: list, loginCommand, error: failure } }));
          break;
        }
        case 'models.snapshot':
          setModels(message.models);
          break;
        case 'engines.snapshot':
          setEngines(message.engines);
          break;
        case 'terminal.snapshot':
          hub.restore(message.terminals);
          break;
        case 'terminal.opened':
          hub.opened(message.terminal);
          break;
        case 'terminal.output':
          hub.output(message.id, message.data);
          break;
        case 'terminal.exit':
          hub.exited(message.id, message.code);
          break;
        case 'terminal.closed':
          hub.closed(message.id);
          break;
      }
    }, (next) => {
      setConnection(next);
      if (next !== 'open') {
        setSettingsFresh(false);
        // A reply cannot come over a closed socket: nothing stays held back by it.
        restarts.current.clear();
      }
      if (next === 'open') link.current?.send({ type: 'models.list' });
    }, url);
    link.current = current;
    return () => current.close();
  }, [token, url, hub, showError, keepLimits]);

  // The last size a terminal was fitted to is the size the next new session starts at.
  const transmit = (message: ClientMessage): boolean => {
    if (message.type === 'terminal.resize') size.current = { cols: message.cols, rows: message.rows };
    return link.current?.send(message) ?? false;
  };
  sendRef.current = transmit;
  const send = (message: ClientMessage): boolean => {
    if (!fitsFrame(message)) {
      setNotice('This change is too large to send: the limit is 64 KiB.');
      return false;
    }
    if (transmit(message)) return true;
    setNotice('Not connected to the CodeRay core. It reconnects on its own; try again in a moment.');
    return false;
  };
  const sendBoard = (message: BoardClientMessage): boolean => {
    if (message.type === 'board.session.switch-account') switches.current.add(message.requestId);
    const sent = send(message);
    if (!sent && message.type === 'board.session.switch-account') switches.current.delete(message.requestId);
    return sent;
  };
  // The settings panel shows its own failures: the board's toast sits under its backdrop.
  const sendSettings = (message: BoardClientMessage): boolean => {
    if (message.type === 'launch.settings.save') saves.current.add(message.requestId);
    if (transmit(message)) return true;
    if (message.type === 'launch.settings.save') saves.current.delete(message.requestId);
    return false;
  };

  // Settings, as the classic view keeps them.
  const loadProviders = (id: string): void => {
    const sent = send({ type: 'account.providers', requestId: crypto.randomUUID(), id });
    setProviders((lists) => ({
      ...lists,
      [id]: { providers: [], loginCommand: '', ...lists[id], loading: sent, error: sent ? null : 'Not connected to the core. Check the connection and try again.' },
    }));
  };
  const openSettings = (category?: CategoryId): void => {
    send({ type: 'settings.get' });
    setSettingsCategory(category);
    setSettingsOpen(true);
  };
  const openSettingsRef = useRef(openSettings);
  openSettingsRef.current = openSettings;
  useEffect(() => {
    if (!active) {
      setSettingsFresh(false);
      return;
    }
    sendRef.current({ type: 'settings.get' });
  }, [active]);
  const lastSettingsRequest = useRef(settingsRequest);
  useEffect(() => {
    if (settingsRequest === lastSettingsRequest.current) return;
    lastSettingsRequest.current = settingsRequest;
    if (live.current.active) openSettingsRef.current();
  }, [settingsRequest]);
  const onboarding = active && settingsFresh && !answered && !settingsOpen && settings?.backgroundAi.onboarded === false;
  const finishOnboarding = (choice: BackgroundAiChoice | null): void => {
    if (!send({ type: 'background-ai.onboarded', requestId: crypto.randomUUID(), onboarded: true })) return;
    if (choice) send({ type: 'background-ai.save', requestId: crypto.randomUUID(), choice });
    setAnswered(true);
  };
  const toReview = (settings?.servers.filter((server) => server.status === 'unapproved').length ?? 0)
    + (settings?.externalEdits.ideServers || settings?.externalEdits.trust ? 1 : 0)
    + (settings?.policy.externalEdits.ide || settings?.policy.externalEdits.project ? 1 : 0);
  useEffect(() => {
    onReview(project.id, toReview);
  }, [onReview, project.id, toReview]);
  useEffect(() => {
    onLimits(project.id, limits);
  }, [onLimits, project.id, limits]);

  // What the sidebar and the app hear about this project.
  const cards = useMemo(() => cardsOf(board), [board]);
  const needsYou = cards.filter((card) => card.status === 'needs-you').length;
  useEffect(() => {
    onBadge(project.id, needsYou);
  }, [onBadge, project.id, needsYou]);
  const busy = cards.filter((card) => card.status === 'working' || card.status === 'needs-you');
  // Sorted by id: a card moved on the board is still the same set.
  const busyKey = busy.map((card) => `${card.id}\u0000${card.title}`).sort().join('\u0001');
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    onBusy(project.id, busyRef.current.map((card) => card.title));
  }, [onBusy, project.id, busyKey]);
  const cardsKey = cards.map((card) => `${card.id}\u0000${card.title}`).join('\u0001');
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  useEffect(() => {
    onCards?.(project.id, cardsRef.current.map((card) => ({ cardId: card.id, title: card.title })));
  }, [onCards, project.id, cardsKey]);
  const lastOpenRequest = useRef(openRequest?.seq ?? 0);
  useEffect(() => {
    if (!openRequest || openRequest.seq === lastOpenRequest.current) return;
    lastOpenRequest.current = openRequest.seq;
    if (openRequest.projectId !== project.id) return;
    setSettingsOpen(false);
    setView('board');
    // The session is open already: what the owner meant is to type in it.
    if (live.current.openId === openRequest.cardId) hub.focus(openRequest.cardId);
    setOpenId(openRequest.cardId);
  }, [openRequest, project.id, hub]);
  const status = statusFrom(connection, cards);
  const statusRef = useRef(status);
  statusRef.current = status;
  useEffect(() => {
    onStatus(project.id, statusRef.current);
  }, [onStatus, project.id, status.kind, status.line]);
  // A view that goes away, as when its core fails, leaves nothing counted in the sidebar or asked about at quit.
  useEffect(() => () => {
    onBadge(project.id, 0);
    onBusy(project.id, []);
    onReview(project.id, 0);
    onLimits(project.id, NO_LIMITS);
    onCards?.(project.id, []);
  }, [onBadge, onBusy, onReview, onLimits, onCards, project.id]);

  useEffect(() => {
    if (notice === null) return;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  // Sessions.
  const openCard = openId !== null ? (board?.cards[openId] ?? null) : null;
  const shownOnce = useRef<{ id: string; columnId: string | null; index: number } | null>(null);
  useEffect(() => {
    if (openCard) {
      const column = board?.columns.find((entry) => entry.cardIds.includes(openCard.id));
      shownOnce.current = { id: openCard.id, columnId: column?.id ?? null, index: column?.cardIds.indexOf(openCard.id) ?? 0 };
    } else if (openId !== null && shownOnce.current?.id === openId) {
      // A card deleted while it is open closes the view, and the card that took its place takes the focus; a card the core has started but not
      // yet listed keeps waiting for it.
      const { columnId, index } = shownOnce.current;
      const left = board?.columns.find((entry) => entry.id === columnId)?.cardIds ?? [];
      shownOnce.current = null;
      focusCard.current = left[Math.min(index, left.length - 1)] ?? '';
      setOpenId(null);
    }
  }, [openCard, openId, board]);
  const start = (columnId: string, pick: SessionPick): void => {
    const requestId = crypto.randomUUID();
    starts.current.add(requestId);
    if (!send({ type: 'board.session.new', requestId, columnId, engine: pick.engine, accountId: pick.accountId, model: pick.model, ...size.current })) {
      starts.current.delete(requestId);
    }
  };
  // The id of the request sent; null when nothing went out: no connection, or the card is already restarting.
  const restart = (cardId: string, fitted?: { cols: number; rows: number }): string | null => {
    if ([...restarts.current.values()].includes(cardId)) return null;
    const requestId = crypto.randomUUID();
    restarts.current.set(requestId, cardId);
    if (send({ type: 'board.session.reload', requestId, cardId, ...(fitted ?? size.current) })) return requestId;
    restarts.current.delete(requestId);
    return null;
  };
  const back = useCallback(() => {
    focusCard.current = live.current.openId;
    setOpenId(null);
  }, []);
  const openSession = useCallback((cardId: string) => {
    // Opening the session that is open is going to its terminal.
    if (live.current.openId === cardId) {
      hub.focus(cardId);
      return;
    }
    setView('board');
    setOpenId(cardId);
  }, [hub]);
  // A project view takes the main area, so a session open in it closes.
  const showView = useCallback((entry: ProjectViewMode) => {
    setView(entry);
    setOpenId(null);
  }, []);
  useLayoutEffect(() => {
    if (openId !== null || focusCard.current === null) return;
    const id = focusCard.current;
    focusCard.current = null;
    // A session deleted from the panel leaves the focus on the panel's next row.
    if ((document.activeElement as Element | null)?.closest?.('.spanel')) return;
    const root = boardRef.current;
    (root?.querySelector<HTMLElement>(id === '' ? '.bcard, .bbtn' : `[data-card-id="${CSS.escape(id)}"]`) ?? root?.querySelector<HTMLElement>('.bcard, .bbtn'))?.focus();
  }, [openId]);

  const accountLabel = useCallback((card: CardView): string | null => {
    // A shell has no account: its meta names the folder it opened in.
    if (card.engine === 'shell') return project.root.split(/[\\/]/).filter(Boolean).pop() ?? null;
    if (card.accountId === null) return 'System';
    const account = settings?.accounts.engines.find((entry) => entry.engine === card.engine)?.accounts.find((entry) => entry.id === card.accountId);
    return account?.email ?? null;
  }, [settings, project.root]);

  // Esc goes back to the board, except inside the terminal, where it belongs to the agent (it interrupts claude). While the session's scheme fills
  // the screen there is no terminal to go back from: the key brings the terminal back first.
  const schemeFills = openCard ? schemes[openCard.id]?.expanded === true : false;
  useEffect(() => {
    if (!active || !openCard || settingsOpen || newIn !== null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if ((event.target as HTMLElement | null)?.closest?.('.xterm, .scheme, .spanel, .spanel-grip, [role="dialog"], [role="menu"]')) return;
      event.preventDefault();
      if (schemeFills) setSchemeRestore((count) => count + 1);
      else back();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, openCard, settingsOpen, newIn, back, schemeFills]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!live.current.active || !(event.metaKey || event.ctrlKey) || event.key !== ',' || event.defaultPrevented) return;
      // The new session dialog is modal: settings wait until it is closed.
      if (live.current.dialogOpen) return;
      event.preventDefault();
      openSettingsRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // Cmd+\ opens or closes the open session's scheme pane, from the terminal too; the code keeps it on any keyboard layout.
  const schemeShown = useRef(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.key !== '\\' && event.code !== 'Backslash') || event.altKey || event.shiftKey || event.defaultPrevented) return;
      if (!(isMac() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
      if (!live.current.active || !schemeShown.current || live.current.settingsOpen || live.current.dialogOpen) return;
      if ((event.target as HTMLElement | null)?.closest?.('[role="dialog"], [role="menu"]')) return;
      event.preventDefault();
      setSchemeRequest((count) => count + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Cmd+B hides and shows the sessions panel, from the terminal too; Ctrl+B there is the shell's own (tmux's prefix, readline's backward-char).
  const togglePanel = useRef(layout.toggle);
  togglePanel.current = layout.toggle;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.code !== 'KeyB' && event.key.toLowerCase() !== 'b') || event.altKey || event.shiftKey || event.repeat || event.defaultPrevented) return;
      const mac = isMac();
      if (!(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
      if (!live.current.active || live.current.settingsOpen || live.current.dialogOpen) return;
      const inside = (selector: string) => (event.target as HTMLElement | null)?.closest?.(selector);
      if (inside('[role="dialog"], [role="menu"]') || (!mac && inside('.xterm'))) return;
      // A text field keeps the key, so an inline rename keeps its draft; the terminal's own field is not one.
      if (!inside('.xterm') && (typing(event.target) || typing(document.activeElement))) return;
      event.preventDefault();
      togglePanel.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Views.
  const c4 = snapshot?.c4 && snapshot.c4.containers.length > 0 ? snapshot.c4 : null;
  // With the background AI off and nothing built, the Overview tab says how to get it instead of opening an empty card.
  const overviewOff = snapshot?.status.backgroundAi.state === 'off' && (snapshot.overview?.groups.length ?? 0) === 0;
  const views: ProjectViewMode[] = ['board', ...(snapshot?.overview !== undefined || overviewOff ? ['overview' as const] : []), ...(c4 ? ['c4' as const] : [])];
  const unavailable = (entry: ProjectViewMode): boolean => entry === 'overview' && overviewOff;
  const available = views.filter((entry) => !unavailable(entry));
  const shownView: ProjectViewMode = available.includes(view) ? view : 'board';
  const branch = gitStatus?.repo ? (gitStatus.branch ?? (gitStatus.sha ? gitStatus.sha.slice(0, 7) : null)) : null;
  const name = snapshot?.projectName ?? project.name;
  const sessionShown = openCard !== null && shownView === 'board';
  schemeShown.current = sessionShown && showsToggle(openCard, snapshot);
  const plan = openCard?.control.plan ?? null;
  const draftKey = openCard && plan ? `${openCard.id}:${plan.id}:${plan.revision}` : null;
  const review = openCard?.control.review ?? null;
  const questionKey = openCard && review ? `${openCard.id}:${review.id}` : null;
  const tabId = (entry: ProjectViewMode) => `${ids}-tab-${entry}`;
  const paneId = (entry: ProjectViewMode) => `${ids}-pane-${entry}`;
  const pane = (entry: ProjectViewMode) => ({ id: paneId(entry), role: 'tabpanel', 'aria-labelledby': tabId(entry) });

  return (
    <div className={`pboard${active ? '' : ' away'}`} inert={!active} style={{ '--spanel-w': `${panelDrag ?? layout.width}px` } as CSSProperties}>
      <div className="pboard-body" inert={onboarding}>
        <SessionPanel
          project={project}
          name={name}
          branch={branch}
          detached={gitStatus?.detached}
          board={board}
          openId={sessionShown && openCard ? openCard.id : null}
          view={shownView}
          views={views}
          unavailable={unavailable}
          connection={connection}
          models={models}
          accounts={settings?.accounts.engines ?? NO_ACCOUNTS}
          accountLabel={accountLabel}
          tabId={tabId}
          paneId={paneId}
          collapsed={layout.collapsed}
          onToggleCollapsed={layout.toggle}
          onOpen={openSession}
          onView={showView}
          onNewSession={setNewIn}
          onRestart={restart}
          send={sendBoard}
        />
        {!layout.collapsed && (
          <div className="spanel-grip">
            <Splitter
              orientation="vertical"
              value={panelDrag ?? layout.width}
              min={PANEL_WIDTH.min}
              max={PANEL_WIDTH.max}
              onChange={(px) => (panelDragging.current ? setPanelDrag(px) : layout.setWidth(px))}
              onDragStart={() => {
                panelDragging.current = true;
                setPanelDrag(layout.width);
                setPanelHeld(true);
              }}
              onDragEnd={(px) => {
                panelDragging.current = false;
                setPanelDrag(null);
                if (px !== null) {
                  layout.setWidth(px);
                  if (sessionShown && openCard) hub.fit(openCard.id);
                }
                window.requestAnimationFrame(() => window.requestAnimationFrame(() => setPanelHeld(false)));
              }}
              label="Resize sessions panel"
            />
          </div>
        )}
        <div className="pb-main">
          {layout.collapsed && connection !== 'open' && <div className="pb-conn-bar"><ConnectionPill connection={connection} /></div>}
          <div ref={boardRef} className="pb-pane" hidden={shownView !== 'board' || sessionShown} {...pane('board')}>
            {board ? (
              <BoardScreen
                board={board} send={sendBoard} onOpen={openSession} onNewSession={setNewIn} onRestart={restart} models={models} accountLabel={accountLabel}
                accounts={settings?.accounts.engines ?? NO_ACCOUNTS}
              />
            ) : (
              <div className="pb-wait" aria-busy="true">
                <div className="pb-wait-cols" aria-hidden="true">
                  {[0, 1, 2, 3].map((index) => <div key={index} className="pb-wait-col" />)}
                </div>
                <p className="pb-wait-line">{connection === 'closed' ? 'The CodeRay core is not reachable. It reconnects on its own.' : 'Loading the board…'}</p>
              </div>
            )}
          </div>
          {sessionShown && openCard && (
            <div className="pb-pane pb-session">
              <SessionView
                key={openCard.id}
                card={openCard}
                hub={hub}
                visible={active}
                send={sendBoard}
                onBack={back}
                onRestart={restart}
                permissionLabel={permissionLabel(openCard.permission)}
                tab={tabs.find((entry) => entry.id === openCard.id) ?? null}
                error={error}
                accounts={settings?.accounts.engines ?? NO_ACCOUNTS}
                models={models}
                snapshot={snapshot}
                sendAny={send}
                projectName={name}
                root={project.root}
                results={results}
                drafts={draftKey ? (drafts[draftKey] ?? NO_NOTES) : NO_NOTES}
                onDrafts={(notes) => {
                  if (draftKey) setDrafts((previous) => ({ ...previous, [draftKey]: notes }));
                }}
                questions={questionKey ? (questions[questionKey] ?? NO_QUESTIONS) : NO_QUESTIONS}
                onQuestions={(asked) => {
                  if (questionKey) setQuestions((previous) => ({ ...previous, [questionKey]: asked }));
                }}
                backgroundAi={snapshot?.status.backgroundAi ?? CHECKING}
                onOpenSettings={() => openSettings('background')}
                onNotice={setNotice}
                scheme={schemes[openCard.id] ?? freshMemory(openCard.control)}
                onScheme={(memory) => {
                  const cardId = openCard.id;
                  setSchemes((previous) => (sameMemory(previous[cardId], memory) ? previous : { ...previous, [cardId]: memory }));
                }}
                schemeRequest={schemeRequest}
                schemeRestore={schemeRestore}
                holdFit={panelHeld}
              />
            </div>
          )}
          {shownView === 'overview' && snapshot && (
            <div className="pb-pane pb-scheme" {...pane('overview')}>
              <ReactFlowProvider>
                {snapshot.overview && snapshot.overview.groups.length > 0 ? (
                  <OverviewView snapshot={snapshot} overview={snapshot.overview} onRebuild={() => send({ type: 'map.overview' })} />
                ) : (
                  <OverviewPending overview={snapshot.overview} backgroundAi={snapshot.status.backgroundAi} onRebuild={() => send({ type: 'map.overview' })} onOpenSettings={() => openSettings('background')} />
                )}
              </ReactFlowProvider>
            </div>
          )}
          {shownView === 'c4' && snapshot && c4 && (
            <div className="pb-pane pb-scheme" {...pane('c4')}>
              <ReactFlowProvider>
                <C4View snapshot={snapshot} model={c4} />
              </ReactFlowProvider>
            </div>
          )}
          {notice !== null && (
            <div className="pb-toast" role="alert">
              <span className="pb-toast-dot" aria-hidden="true" />
              <span className="pb-toast-text">{notice}</span>
              <button type="button" className="pb-toast-x" aria-label="Dismiss" onClick={() => setNotice(null)}>
                <svg className="sico small" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
              </button>
            </div>
          )}
        </div>
      </div>
      {newIn !== null && (
        <NewSessionDialog
          columnId={newIn}
          engines={engines}
          accounts={settings?.accounts.engines ?? []}
          models={models}
          launch={launch ?? NO_LAUNCH}
          last={loadLastPick(storage(), project.id)}
          projectRoot={project.root}
          onStart={(pick) => {
            saveLastPick(storage(), project.id, { engine: pick.engine, model: pick.model });
            const columnId = newIn;
            setNewIn(null);
            if (pick.makeDefault && pick.engine !== 'shell' && launch) {
              const { engine, accountId } = pick;
              send({
                type: 'launch.settings.save',
                requestId: crypto.randomUUID(),
                level: 'project',
                settings: { ...launch.project, defaultAccounts: { ...launch.project.defaultAccounts, [engine]: accountId } },
              });
            }
            start(columnId, pick);
          }}
          onCancel={() => setNewIn(null)}
        />
      )}
      {settingsOpen && (
        <SettingsPanel
          settings={settings}
          lastResult={settingsResult}
          providers={providers}
          loadProviders={loadProviders}
          sessionServers={mcpServers}
          send={send}
          onClose={() => setSettingsOpen(false)}
          initialCategory={settingsCategory}
          projectName={name}
          launch={launch ?? undefined}
          sendBoard={sendSettings}
          boardError={error}
        />
      )}
      {onboarding && settings && (
        <Onboarding
          view={settings.backgroundAi}
          onUseFound={() => finishOnboarding({ mode: 'auto' })}
          onChoose={() => {
            finishOnboarding(null);
            openSettings('background');
          }}
          onWithoutAi={() => finishOnboarding({ mode: 'off' })}
          onSkip={() => finishOnboarding(null)}
        />
      )}
    </div>
  );
}
