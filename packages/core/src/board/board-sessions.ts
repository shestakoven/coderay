import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { EMPTY_CONTROL } from '@ide/protocol';
import type { BoardView, CardEngine, CardRecord, CardStatus, CardView, EngineId } from '@ide/protocol';
import { SYSTEM_HOME, type AccountHome } from '../accounts/account-homes';
import type { AccountStore } from '../accounts/account-store';
import { linkSharedConfig } from '../accounts/shared-config';
import type { TerminalService } from '../terminal/terminal-service';
import { defaultTranscriptsDir, transcriptPath } from '../watchdog/recovery';
import { removeBoardHookFiles, writeBoardHookFiles } from './board-hooks';
import { gitBranch, sessionIdFinder, type FindSessionId } from './board-session-ids';
import { BoardError, type BoardStore } from './board-store';
import { cardLaunch, LaunchError, type CardCommands } from './card-launch';
import { nextStatus, type BoardEvent, type StatusSignal } from './card-status';
import type { LaunchSettingsStore } from './launch-settings';
import { asksAtStartup, failureLine, ScreenTail } from './startup-question';

export interface BoardSessionsOptions {
  root: string;
  store: BoardStore;
  settings: LaunchSettingsStore;
  terminals: TerminalService;
  accounts: Partial<Record<EngineId, AccountStore>>;
  commands: CardCommands;
  runDir: string;
  hookTarget: { url: string; secret: string };
  findSessionId?: FindSessionId;
  branchOf?: (cwd: string) => Promise<string | null>;
  quietMs?: number;
}

interface SessionPick {
  engine: CardEngine;
  accountId: string | null;
  model: string | null;
}

// A card whose CLI this core started.
interface Live {
  engine: CardEngine;
  status: CardStatus;
  workdir: CardView['workdir'];
  cwd: string | null;
  startedAt: number;
  searched: boolean;
  quiet: NodeJS.Timeout | undefined;
  screen: ScreenTail;
  prompted: boolean;
  // The owner typed something: an exit after that is theirs, not a failed launch.
  typed: boolean;
  failure: string | null;
  asking: NodeJS.Timeout | undefined;
}

const DEFAULT_QUIET_MS = 4000;
const STARTUP_QUESTION_MS = 2000;
const FAILED_LAUNCH_MS = 5000;
const ESC = '\x1b';
// What xterm sends by itself: its replies to the CLI's queries, as CSI, OSC or DCS strings.
const TERMINAL_REPLY = /^\x1b[[\]P]/;
// Enter, Esc, Ctrl-C, Ctrl-D or a numbered choice; a letter can be the start of a typed key or name.
const ANSWER_KEYS = /^(?:[\r\x03\x04\x1b]|[1-9])$/;
const NO_HOOK_FILES = { claudeSettingsPath: '', codexNotify: [] };

const learnsSessionId = (engine: CardEngine): boolean => engine === 'codex' || engine === 'opencode';
// After /clear or /resume inside the CLI its hooks report the session it moved to.
const takesReportedId = (engine: CardEngine): boolean => engine !== 'shell';
// claude reports its prompts through hooks; codex and opencode only show them as an Enter in the PTY.
const promptsOnEnter = (engine: CardEngine): boolean => engine === 'codex' || engine === 'opencode';
const ended = (status: CardStatus): boolean => status === 'stopped' || status === 'failed';
// The process itself starts, stops and fails a card, and the core reads its startup questions off the screen.
const CORE_SIGNALS: ReadonlySet<StatusSignal> = new Set(['start', 'exit', 'fail', 'question']);

export class BoardSessions {
  private readonly options: BoardSessionsOptions;
  private readonly findSessionId: FindSessionId;
  private readonly branchOf: (cwd: string) => Promise<string | null>;
  private readonly quietMs: number;
  private readonly live = new Map<string, Live>();
  private readonly busy = new Map<string, Promise<void>>();
  private readonly listeners = new Set<(board: BoardView) => void>();

  constructor(options: BoardSessionsOptions) {
    this.options = options;
    this.findSessionId = options.findSessionId ?? sessionIdFinder({
      root: options.root, commands: options.commands, accounts: options.accounts,
      held: () => new Set(Object.values(options.store.read().cards).flatMap((card) => card.engineSessionId ?? [])),
    });
    this.branchOf = options.branchOf ?? gitBranch;
    this.quietMs = options.quietMs ?? DEFAULT_QUIET_MS;
  }

  view(): BoardView {
    const { columns, cards } = this.options.store.read();
    const views = Object.values(cards).map((card): [string, CardView] => {
      const live = this.live.get(card.id);
      return [card.id, {
        ...card, status: live?.status ?? 'stopped', workdir: live?.workdir ?? null, resumable: this.resumable(card), failure: live?.failure ?? null, control: EMPTY_CONTROL,
      }];
    });
    return { columns, cards: Object.fromEntries(views) };
  }

  onChange(listener: (board: BoardView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(columnId: string, pick: SessionPick, cols: number, rows: number): Promise<string> {
    const shell = pick.engine === 'shell';
    const accountId = shell ? null : pick.accountId;
    this.homeOf(pick.engine, accountId);
    const card = this.options.store.addCard(columnId, {
      title: shell ? 'Terminal' : pick.engine,
      titleSource: 'default',
      engine: pick.engine,
      accountId,
      model: shell ? null : pick.model,
      permission: this.options.settings.view().effective.permission,
      engineSessionId: pick.engine === 'claude' ? randomUUID() : null,
    });
    try {
      this.launch(card, false, cols, rows);
    } catch (error) {
      this.options.store.deleteCard(card.id);
      removeBoardHookFiles(this.options.runDir, card.id);
      throw error;
    }
    this.emit();
    return card.id;
  }

  resume(cardId: string, cols: number, rows: number): Promise<void> {
    return this.serial(cardId, async () => {
      this.mustBeEnded(cardId);
      await this.options.terminals.close(cardId);
      this.launch(this.cardOf(cardId), true, cols, rows);
      this.emit();
    });
  }

  /** A new CLI process in the same card, with a new conversation. */
  restart(cardId: string, cols: number, rows: number): Promise<void> {
    return this.serial(cardId, async () => {
      this.mustBeEnded(cardId);
      await this.options.terminals.close(cardId);
      const card = this.cardOf(cardId);
      const engineSessionId = card.engine === 'claude' ? randomUUID() : null;
      // Stored once the process runs: a launch that throws keeps the old conversation resumable.
      this.launch({ ...card, engineSessionId }, false, cols, rows);
      this.options.store.updateCard(cardId, { engineSessionId });
      this.emit();
    });
  }

  stop(cardId: string): Promise<void> {
    return this.serial(cardId, async () => {
      await this.options.terminals.close(cardId);
      this.signal(cardId, 'exit');
    });
  }

  deleteCard(cardId: string): Promise<void> {
    return this.serial(cardId, async () => {
      await this.options.terminals.close(cardId);
      clearTimeout(this.live.get(cardId)?.quiet);
      clearTimeout(this.live.get(cardId)?.asking);
      this.live.delete(cardId);
      this.options.store.deleteCard(cardId);
      removeBoardHookFiles(this.options.runDir, cardId);
      this.emit();
    });
  }

  seen(cardId: string): void {
    this.signal(cardId, 'seen');
  }

  /** A non-zero exit soon after launch, before the owner typed anything, is a failed launch. */
  exited(cardId: string, code: number | null): void {
    const live = this.live.get(cardId);
    if (live === undefined) return;
    const failed = code !== null && code !== 0 && !live.typed && Date.now() - live.startedAt < FAILED_LAUNCH_MS;
    if (!this.step(live, failed ? 'fail' : 'exit')) return;
    if (failed) live.failure = failureLine(live.screen.exitText) ?? `Exited with code ${code} right after launch.`;
    this.emit();
  }

  event(event: BoardEvent): void {
    if (CORE_SIGNALS.has(event.signal)) return;
    const live = this.live.get(event.cardId);
    let card = this.record(event.cardId);
    if (live === undefined || card === undefined || ended(live.status)) return;
    let changed = false;
    if (event.cwd !== undefined) this.follow(live, event.cwd);
    if (event.sessionId !== undefined && takesReportedId(card.engine) && event.sessionId !== card.engineSessionId) {
      card = this.options.store.updateCard(card.id, { engineSessionId: event.sessionId });
      changed = true;
    }
    if (event.prompt !== undefined && card.titleSource === 'default' && this.retitle(card.id, event.prompt)) changed = true;
    if (event.signal === 'prompt' ? this.prompted(card, live) : this.step(live, event.signal)) changed = true;
    if (changed) this.emit();
  }

  input(cardId: string, data: string): void {
    const live = this.live.get(cardId);
    if (live === undefined) return;
    this.options.terminals.input(cardId, data);
    if (data === ESC || !TERMINAL_REPLY.test(data)) live.typed = true;
    // Before the first prompt such a key answers what the CLI asked: it is not a prompt, and only the screen drawn next can ask again.
    if (!live.prompted && ANSWER_KEYS.test(data)) {
      live.screen = new ScreenTail();
      if (live.status === 'needs-you') {
        if (this.step(live, 'start')) this.emit();
        return;
      }
    }
    if (data !== '\r' || !promptsOnEnter(live.engine)) return;
    const card = this.record(cardId);
    if (card !== undefined && this.prompted(card, live)) this.emit();
  }

  output(cardId: string, data: string): void {
    const live = this.live.get(cardId);
    if (live === undefined) return;
    // The screen is read for startup questions and for a failed launch's error, both over once the first prompt is in and 5 s passed.
    if (!live.prompted || Date.now() - live.startedAt < FAILED_LAUNCH_MS) live.screen.push(data);
    if (live.engine === 'opencode') this.arm(live);
    // A question drawn after the first check is asked as soon as it shows.
    if (Date.now() - live.startedAt >= STARTUP_QUESTION_MS) this.ask(live);
  }

  private launch(card: CardRecord, resume: boolean, cols: number, rows: number): void {
    const home = this.homeOf(card.engine, card.accountId);
    if (card.engine !== 'shell' && home.dir !== null) this.link(card.engine, home.dir);
    const { root, commands, runDir, hookTarget, terminals } = this.options;
    const hooked = card.engine === 'claude' || card.engine === 'codex';
    const { claudeSettingsPath, codexNotify } = hooked ? writeBoardHookFiles(runDir, card.id, hookTarget) : NO_HOOK_FILES;
    terminals.open(card.id, cols, rows, cardLaunch({ card, resume, root, commands, home, claudeSettingsPath, codexNotify }));
    const live: Live = {
      engine: card.engine, status: nextStatus('stopped', 'start'), workdir: null, cwd: null, startedAt: Date.now(), searched: false, quiet: undefined,
      screen: new ScreenTail(), prompted: false, typed: false, failure: null, asking: undefined,
    };
    // A CLI draws its first screen within the first seconds; one still asking something then waits on the owner.
    live.asking = setTimeout(() => this.ask(live), STARTUP_QUESTION_MS);
    this.live.set(card.id, live);
  }

  private ask(live: Live): void {
    if (live.prompted || live.status !== 'idle' || live.engine === 'shell' || !asksAtStartup(live.engine, live.screen.text)) return;
    if (this.step(live, 'question')) this.emit();
  }

  private mustBeEnded(cardId: string): void {
    if (!ended(this.live.get(cardId)?.status ?? 'stopped')) throw new LaunchError('This session is already running.');
  }

  // claude takes its session id at start but writes the transcript only with the first prompt; --resume without it fails.
  private resumable(card: CardRecord): boolean {
    if (card.engineSessionId === null) return false;
    if (card.engine !== 'claude') return true;
    let configDir: string | null;
    try {
      configDir = this.homeOf('claude', card.accountId).dir;
    } catch {
      return false;
    }
    const dir = configDir === null ? defaultTranscriptsDir() : join(configDir, 'projects');
    return existsSync(transcriptPath(dir, this.options.root, card.engineSessionId));
  }

  private homeOf(engine: CardEngine, accountId: string | null): AccountHome {
    if (engine === 'shell' || accountId === null) return SYSTEM_HOME;
    const store = this.options.accounts[engine];
    if (store === undefined || !store.list().accounts.some((account) => account.id === accountId)) {
      throw new LaunchError('That account no longer exists.');
    }
    return store.home(accountId);
  }

  // The session starts without the owner's settings rather than not at all.
  private link(engine: EngineId, dir: string): void {
    try {
      linkSharedConfig(engine, dir);
    } catch (error) {
      console.error(`board: could not share the CLI config with ${dir}: ${String(error)}`);
    }
  }

  private prompted(card: CardRecord, live: Live): boolean {
    if (ended(live.status)) return false;
    live.prompted = true;
    const changed = this.step(live, 'prompt');
    if (live.engine === 'opencode') this.arm(live);
    this.search(card, live);
    return changed;
  }

  private retitle(cardId: string, prompt: string): boolean {
    const line = prompt.split(/\r?\n/).find((text) => text.trim() !== '');
    if (line === undefined) return false;
    try {
      this.options.store.updateCard(cardId, { title: line, titleSource: 'prompt' });
      return true;
    } catch (error) {
      if (error instanceof BoardError) return false;
      throw error;
    }
  }

  private search(card: CardRecord, live: Live): void {
    if (!learnsSessionId(card.engine) || card.engineSessionId !== null || live.searched) return;
    live.searched = true;
    void this.findSessionId(card, live.startedAt).then((sessionId) => {
      if (sessionId === null) return;
      const { cards } = this.options.store.read();
      const now = Object.hasOwn(cards, card.id) ? cards[card.id] : undefined;
      if (now === undefined || now.engineSessionId !== null || Object.values(cards).some((other) => other.engineSessionId === sessionId)) return;
      this.options.store.updateCard(card.id, { engineSessionId: sessionId });
      this.emit();
    }).catch((error: unknown) => console.error(`board: could not keep the session id of card ${card.id}: ${String(error)}`));
  }

  private follow(live: Live, cwd: string): void {
    live.cwd = cwd;
    void this.branchOf(cwd).then((branch) => {
      if (live.cwd !== cwd || (live.workdir?.path === cwd && live.workdir.branch === branch)) return;
      live.workdir = { path: cwd, branch };
      this.emit();
    }).catch((error: unknown) => console.error(`board: could not follow the workdir ${cwd}: ${String(error)}`));
  }

  private arm(live: Live): void {
    clearTimeout(live.quiet);
    live.quiet = setTimeout(() => {
      if (this.step(live, 'quiet')) this.emit();
    }, this.quietMs);
  }

  private signal(cardId: string, signal: StatusSignal): void {
    const live = this.live.get(cardId);
    if (live !== undefined && this.step(live, signal)) this.emit();
  }

  private step(live: Live, signal: StatusSignal): boolean {
    const status = nextStatus(live.status, signal);
    if (status === live.status) return false;
    live.status = status;
    if (ended(status)) {
      clearTimeout(live.quiet);
      clearTimeout(live.asking);
    }
    return true;
  }

  // stop, delete, resume and restart of one card run one after another: none acts while another still waits for the process to go.
  private async serial(cardId: string, task: () => Promise<void>): Promise<void> {
    this.cardOf(cardId);
    const run = (this.busy.get(cardId) ?? Promise.resolve()).then(task);
    const settled = run.catch(() => {});
    this.busy.set(cardId, settled);
    void settled.then(() => {
      if (this.busy.get(cardId) === settled) this.busy.delete(cardId);
    });
    return run;
  }

  private record(cardId: string): CardRecord | undefined {
    const { cards } = this.options.store.read();
    return Object.hasOwn(cards, cardId) ? cards[cardId] : undefined;
  }

  private cardOf(cardId: string): CardRecord {
    const card = this.record(cardId);
    if (card === undefined) throw new BoardError('That card no longer exists.');
    return card;
  }

  // emit runs inside the PTY's exit and the quiet timer, where a throw would take the core down.
  private emit(): void {
    let board: BoardView;
    try {
      board = this.view();
    } catch (error) {
      console.error(`board: could not read the board: ${String(error)}`);
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(board);
      } catch (error) {
        console.error(`board: a board listener failed: ${String(error)}`);
      }
    }
  }
}
