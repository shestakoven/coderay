import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { EMPTY_CONTROL, MAX_TYPED, tooLongText } from '@ide/protocol';
import type { BoardView, CardControl, CardEngine, CardRecord, CardStatus, CardView, EngineId } from '@ide/protocol';
import { SYSTEM_HOME, type AccountHome } from '../accounts/account-homes';
import type { AccountStore } from '../accounts/account-store';
import { linkSharedConfig } from '../accounts/shared-config';
import type { TerminalService } from '../terminal/terminal-service';
import { defaultTranscriptsDir, transcriptPath } from '../watchdog/recovery';
import { typeable } from './answer-text';
import { boardMcpConfigPath, removeBoardHookFiles, writeBoardHookFiles } from './board-hooks';
import { gitBranch, sessionIdFinder, type FindSessionId } from './board-session-ids';
import { BoardError, type BoardStore } from './board-store';
import { carryClaude, carryCodex, carryOpencode, CarryError } from './carry-conversation';
import { cardLaunch, LaunchError, type CardCommands, type CardMcp } from './card-launch';
import { nextStatus, type BoardEvent, type StatusSignal } from './card-status';
import { ownerNotify } from './codex-notify-config';
import { engineHome } from './engine-home';
import type { LaunchSettingsStore } from './launch-settings';
import { ShellTitle } from './shell-title';
import { asksAtStartup, failureLine, ScreenTail } from './startup-question';
import { workdirOf } from './workdir';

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
  /** The coderay server every agent card is given, at the listening port. */
  mcpUrl: () => string;
  /** A card's token is gone: its process exited or the card was deleted. */
  onTokenDropped?: (cardId: string) => void;
  control?: (cardId: string) => CardControl;
  /** A live card waits on the owner while this holds, whatever its CLI reports. */
  pending?: (cardId: string) => boolean;
}

interface SessionPick {
  engine: CardEngine;
  accountId: string | null;
  model: string | null;
}

// A card whose CLI this core started.
interface Live {
  id: string;
  engine: CardEngine;
  status: CardStatus;
  workdir: CardView['workdir'];
  startedAt: number;
  searched: boolean;
  quiet: NodeJS.Timeout | undefined;
  screen: ScreenTail;
  prompted: boolean;
  // The owner typed something: an exit after that is theirs, not a failed launch.
  typed: boolean;
  // A shell card still titled by default names itself after the owner's first command.
  shellTitle: ShellTitle | undefined;
  failure: string | null;
  asking: NodeJS.Timeout | undefined;
  // The first startup check has run: until then the screen may still hold a question that an answer typed by CodeRay would answer.
  checked: boolean;
  // Printable input since the last Enter: an Enter without it is no prompt.
  line: boolean;
  // The process's coderay token, held in memory only, and whether its CLI connected: null until it does or its first turn ends.
  token: string | null;
  mcpConnected: boolean | null;
  // The last cwd whose workdir is known, and the cwd lookups asked and applied: a late answer never undoes a newer one.
  place: { cwd: string; top: string } | null;
  follows: number;
  followed: number;
  // Messages CodeRay types: those waiting for the previous one's Enter, and those whose claude hook prompt is yet to come.
  outbox: string[];
  typing: NodeJS.Timeout | undefined;
  echoes: { text: string; at: number }[];
}

const DEFAULT_QUIET_MS = 4000;
const STARTUP_QUESTION_MS = 2000;
const FAILED_LAUNCH_MS = 5000;
const ESC = '\x1b';
// What xterm sends by itself: its replies to the CLI's queries, as CSI, OSC or DCS strings.
const TERMINAL_REPLY = /^\x1b[[\]P]/;
// Enter, Esc, Ctrl-C, Ctrl-D or a numbered choice; a letter can be the start of a typed key or name.
// Text the owner types or pastes, not a key sequence or a terminal reply.
const PRINTABLE = /^[^\x00-\x1f\x7f-\x9f]/;
const BRACKETED_PASTE = /\x1b\[20[01]~/g;
const ANSWER_KEYS = /^(?:[\r\x03\x04\x1b]|[1-9])$/;
const NO_HOOK_FILES = { claudeSettingsPath: '', codexNotify: [] };
const TOKEN_BYTES = 32;
const STARTING = 'The session is starting. Try again in a moment.';
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
// An Enter in the same write as the paste can land inside it for a CLI that reads the paste in more than one chunk.
const SUBMIT_DELAY_MS = 30;
const ECHO_MS = 10_000;

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();
const recent = (echoes: Live['echoes'], now: number): Live['echoes'] => echoes.filter((echo) => now - echo.at <= ECHO_MS);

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
  // The branch last known for the top of a repo a card worked in, so a stopped card keeps its branch line; a top not asked for yet is read once.
  private readonly parked = new Map<string, string | null>();
  private readonly quietMs: number;
  private readonly live = new Map<string, Live>();
  private readonly busy = new Map<string, Promise<void>>();
  // A card being reloaded stops and starts inside one change: the board never sees it stopped in between.
  private readonly reloading = new Set<string>();
  private readonly listeners = new Set<(board: BoardView) => void>();
  private readonly signalListeners = new Set<(cardId: string, event: BoardEvent) => void>();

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
      const status = live === undefined ? 'stopped' : !ended(live.status) && this.options.pending?.(card.id) === true ? 'needs-you' : live.status;
      return [card.id, {
        ...card, status, workdir: live?.workdir ?? this.parkedWorkdir(card), resumable: this.resumable(card), failure: live?.failure ?? null,
        control: this.options.control?.(card.id) ?? this.control(card.id),
      }];
    });
    return { columns, cards: Object.fromEntries(views) };
  }

  private parkedWorkdir(card: CardRecord): CardView['workdir'] {
    const top = card.workTop;
    if (top === null) return null;
    if (!this.parked.has(top)) {
      this.parked.set(top, null);
      this.branchOf(top).then((branch) => {
        if (branch === null) return;
        this.parked.set(top, branch);
        this.emit();
      }, () => undefined);
    }
    return { path: top, branch: this.parked.get(top) ?? null };
  }

  onChange(listener: (board: BoardView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Every signal of a live card: its start, each event it reports, opencode's quiet turn end, its exit or failure. */
  onSignal(listener: (cardId: string, event: BoardEvent) => void): () => void {
    this.signalListeners.add(listener);
    return () => this.signalListeners.delete(listener);
  }

  cardOfToken(token: string): string | null {
    const given = Buffer.from(token);
    let found: string | null = null;
    for (const live of this.live.values()) {
      if (live.token === null) continue;
      const expected = Buffer.from(live.token);
      if (given.length === expected.length && timingSafeEqual(given, expected)) found = live.id;
    }
    return found;
  }

  connected(cardId: string): void {
    const live = this.live.get(cardId);
    if (live === undefined || ended(live.status) || live.mcpConnected === true) return;
    live.mcpConnected = true;
    this.emit();
  }

  mcpConnected(cardId: string): boolean | null {
    const live = this.live.get(cardId);
    return live === undefined || ended(live.status) ? null : live.mcpConnected;
  }

  /** What the CLI of a live card reports, before a pending plan or review makes it `needs-you`; null when it is not running. */
  liveStatus(cardId: string): CardStatus | null {
    const live = this.live.get(cardId);
    return live === undefined || ended(live.status) ? null : live.status;
  }

  record(cardId: string): CardRecord | undefined {
    const { cards } = this.options.store.read();
    return Object.hasOwn(cards, cardId) ? cards[cardId] : undefined;
  }

  /** The home an agent card's CLI runs under; null for a shell card or an account that no longer exists. */
  homeOfCard(card: CardRecord): AccountHome | null {
    if (card.engine === 'shell') return null;
    try {
      return this.homeOf(card.engine, card.accountId);
    } catch {
      return null;
    }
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
    this.hear({ cardId: card.id, signal: 'start', resumed: false });
    this.emit();
    return card.id;
  }

  resume(cardId: string, cols: number, rows: number): Promise<void> {
    return this.serial(cardId, async () => {
      this.mustBeEnded(cardId);
      await this.options.terminals.close(cardId);
      this.launch(this.cardOf(cardId), true, cols, rows);
      this.hear({ cardId, signal: 'start', resumed: true });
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
      this.hear({ cardId, signal: 'start', resumed: false });
      this.emit();
    });
  }

  /** The card's process stops and starts again in the same card: its conversation resumes when it can, else a new one begins. */
  reload(cardId: string, cols: number, rows: number): Promise<void> {
    return this.serial(cardId, async () => {
      this.reloading.add(cardId);
      try {
        await this.halt(cardId);
        const card = this.cardOf(cardId);
        if (this.resumable(card)) {
          this.launch(card, true, cols, rows);
          this.hear({ cardId, signal: 'start', resumed: true });
        } else {
          const engineSessionId = card.engine === 'claude' ? randomUUID() : null;
          this.launch({ ...card, engineSessionId }, false, cols, rows);
          this.options.store.updateCard(cardId, { engineSessionId });
          this.hear({ cardId, signal: 'start', resumed: false });
        }
      } finally {
        this.reloading.delete(cardId);
        this.emit();
      }
    });
  }

  stop(cardId: string): Promise<void> {
    return this.serial(cardId, () => this.halt(cardId));
  }

  /**
   * The same conversation under another account: the process stops, the conversation is copied into the account's home and resumed there.
   * One that cannot be copied resumes under the account it had, and the refusal says why.
   * A card with no conversation yet has nothing to carry: it starts fresh under the account.
   */
  switchAccount(cardId: string, accountId: string | null, cols: number, rows: number): Promise<void> {
    return this.serial(cardId, async () => {
      const card = this.cardOf(cardId);
      if (card.engine === 'shell') throw new BoardError('Terminal cards have no account.');
      const to = this.homeOfCard({ ...card, accountId });
      if (to === null) throw new BoardError('That account no longer exists.');
      if (accountId === card.accountId) return;
      if (!this.resumable(card)) {
        await this.halt(cardId);
        const engineSessionId = card.engine === 'claude' ? randomUUID() : null;
        this.launch({ ...card, accountId, engineSessionId }, false, cols, rows);
        this.options.store.updateCard(cardId, { accountId, engineSessionId });
        this.hear({ cardId, signal: 'start', resumed: false });
        this.emit();
        return;
      }
      const from = this.homeOf(card.engine, card.accountId);
      await this.halt(cardId);
      try {
        await this.carry(card, from, to);
      } catch (error) {
        if (!(error instanceof CarryError)) console.error(`board: could not carry the conversation of card ${cardId}: ${String(error)}`);
        const reason = error instanceof CarryError ? error.message : 'Its files could not be copied.';
        const message = `Could not carry the conversation to ${this.accountName(card.engine, accountId)}: ${reason}`;
        try {
          this.relaunch(card, cols, rows);
        } catch (failure) {
          throw new BoardError(`${message} It did not start again: ${failure instanceof Error ? failure.message : String(failure)}`);
        }
        throw new BoardError(message);
      }
      this.relaunch({ ...card, accountId }, cols, rows);
    });
  }

  deleteCard(cardId: string): Promise<void> {
    return this.serial(cardId, async () => {
      await this.options.terminals.close(cardId);
      const live = this.live.get(cardId);
      if (live !== undefined) {
        clearTimeout(live.quiet);
        clearTimeout(live.asking);
        clearTimeout(live.typing);
        this.dropToken(live);
      }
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
    const signal = failed ? 'fail' : 'exit';
    if (!this.step(live, signal)) return;
    if (failed) live.failure = failureLine(live.screen.exitText) ?? `Exited with code ${code} right after launch.`;
    this.hear({ cardId, signal });
    if (!this.reloading.has(cardId)) this.emit();
  }

  event(event: BoardEvent): void {
    if (CORE_SIGNALS.has(event.signal)) return;
    const live = this.live.get(event.cardId);
    let card = this.record(event.cardId);
    if (live === undefined || card === undefined || ended(live.status)) return;
    let changed = false;
    let heard: BoardEvent = event.signal === 'prompt' ? { ...event, typed: this.echoed(live, event.prompt) } : event;
    if (event.cwd !== undefined) this.follow(live, event.cwd);
    if (event.sessionId !== undefined && takesReportedId(card.engine) && event.sessionId !== card.engineSessionId) {
      // A card that held no id yet is learning it, not moving to another conversation.
      if (card.engineSessionId !== null) heard = { ...heard, newSession: true };
      card = this.options.store.updateCard(card.id, { engineSessionId: event.sessionId });
      changed = true;
    }
    if (event.prompt !== undefined && card.titleSource === 'default' && this.retitle(card.id, event.prompt)) changed = true;
    if (event.signal === 'prompt' ? this.prompted(card, live) : this.step(live, event.signal)) changed = true;
    if (event.signal === 'turn-end' && this.turnEnded(live)) changed = true;
    this.hear(heard);
    if (changed) this.emit();
  }

  /** Types `text` into a live card as the owner's message: pasted, then sent with Enter. */
  typeMessage(cardId: string, text: string): void {
    const live = this.live.get(cardId);
    if (live === undefined || ended(live.status)) throw new BoardError('That session is not running.');
    // A shell would run the answer as a command.
    if (live.engine === 'shell') throw new BoardError('Answers can be typed only into an agent session.');
    if (!live.checked) throw new BoardError(STARTING);
    const message = typeable(text);
    if (message.length > MAX_TYPED) throw new BoardError(tooLongText(message.length));
    live.typed = true;
    const now = Date.now();
    live.echoes = [...recent(live.echoes, now), { text: message, at: now }];
    live.outbox.push(message);
    if (live.typing === undefined) this.paste(live);
  }

  input(cardId: string, data: string): void {
    const live = this.live.get(cardId);
    if (live === undefined) return;
    this.options.terminals.input(cardId, data);
    if (data === ESC || !TERMINAL_REPLY.test(data)) {
      live.typed = true;
      if (live.shellTitle !== undefined) this.nameShell(live, data);
    }
    // Before the first prompt such a key answers what the CLI asked: it is not a prompt, and only the screen drawn next can ask again.
    if (!live.prompted && ANSWER_KEYS.test(data)) {
      live.screen = new ScreenTail();
      if (live.status === 'needs-you') {
        if (this.step(live, 'start')) this.emit();
        return;
      }
    }
    if (data === '\r') {
      // An Enter without a typed line confirms a prompt of the CLI's own or does nothing: it is no message to the agent.
      const sent = live.line;
      live.line = false;
      if (sent && promptsOnEnter(live.engine)) this.entered(live, false);
    } else if (PRINTABLE.test(data.replace(BRACKETED_PASTE, ''))) live.line = true;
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
    const chain = card.engine === 'codex' ? ownerNotify(join(engineHome('codex', home), 'config.toml')) : null;
    const { claudeSettingsPath, codexNotify } = hooked ? writeBoardHookFiles(runDir, card.id, hookTarget, chain) : NO_HOOK_FILES;
    const token = card.engine === 'shell' ? null : randomBytes(TOKEN_BYTES).toString('base64url');
    const mcp: CardMcp | null = token === null ? null : { url: this.options.mcpUrl(), token, claudeConfigPath: boardMcpConfigPath(runDir, card.id) };
    terminals.open(card.id, cols, rows, cardLaunch({ card, resume, root, commands, home, claudeSettingsPath, codexNotify, mcp }));
    const live: Live = {
      id: card.id, engine: card.engine, status: nextStatus('stopped', 'start'), workdir: null, startedAt: Date.now(), searched: false, quiet: undefined,
      screen: new ScreenTail(), prompted: false, typed: false, shellTitle: card.engine === 'shell' && card.titleSource === 'default' ? new ShellTitle() : undefined, failure: null, asking: undefined, checked: false, line: false, token, mcpConnected: null,
      place: null, follows: 0, followed: 0, outbox: [], typing: undefined, echoes: [],
    };
    // A CLI draws its first screen within the first seconds; one still asking something then waits on the owner.
    live.asking = setTimeout(() => {
      live.checked = true;
      this.ask(live);
    }, STARTUP_QUESTION_MS);
    this.live.set(card.id, live);
  }

  private async halt(cardId: string): Promise<void> {
    await this.options.terminals.close(cardId);
    this.signal(cardId, 'exit');
  }

  private relaunch(card: CardRecord, cols: number, rows: number): void {
    this.launch(card, true, cols, rows);
    if (this.record(card.id)?.accountId !== card.accountId) this.options.store.updateCard(card.id, { accountId: card.accountId });
    this.hear({ cardId: card.id, signal: 'start', resumed: true });
    this.emit();
  }

  private carry(card: CardRecord, from: AccountHome, to: AccountHome): Promise<void> {
    const sessionId = card.engineSessionId!;
    if (card.engine === 'claude') return carryClaude(engineHome('claude', from), engineHome('claude', to), this.options.root, sessionId);
    if (card.engine === 'codex') return carryCodex(engineHome('codex', from), engineHome('codex', to), sessionId);
    const { opencode } = this.options.commands;
    if (opencode === undefined) throw new CarryError('opencode is not installed.');
    return carryOpencode(opencode, from, to, this.options.root, sessionId);
  }

  private accountName(engine: EngineId, accountId: string | null): string {
    return this.options.accounts[engine]?.label(accountId) ?? 'System';
  }

  private control(cardId: string): CardView['control'] {
    const mcpConnected = this.mcpConnected(cardId);
    return mcpConnected === null ? EMPTY_CONTROL : { ...EMPTY_CONTROL, mcpConnected };
  }

  // A CLI that has not connected by the end of a turn will not: the card says so instead of a plan that never shows.
  private turnEnded(live: Live): boolean {
    if (live.mcpConnected !== null) return false;
    live.mcpConnected = false;
    console.warn(`board-mcp: ${live.id} (${live.engine}) did not connect before its turn ended`);
    return true;
  }

  private dropToken(live: Live): void {
    if (live.token === null) return;
    live.token = null;
    try {
      this.options.onTokenDropped?.(live.id);
    } catch (error) {
      console.error(`board: could not close the coderay sessions of card ${live.id}: ${String(error)}`);
    }
  }

  private hear(event: BoardEvent): void {
    for (const listener of this.signalListeners) {
      try {
        listener(event.cardId, event);
      } catch (error) {
        console.error(`board: a signal listener failed: ${String(error)}`);
      }
    }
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

  private nameShell(live: Live, data: string): void {
    if (this.record(live.id)?.titleSource !== 'default') {
      live.shellTitle = undefined;
      return;
    }
    const word = live.shellTitle?.feed(data) ?? null;
    if (word === null) return;
    live.shellTitle = undefined;
    try {
      this.options.store.updateCard(live.id, { title: `Terminal · ${word}`, titleSource: 'prompt' });
      this.emit();
    } catch (error) {
      if (!(error instanceof BoardError)) throw error;
    }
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
    const asked = (live.follows += 1);
    const known = live.place?.cwd === cwd ? Promise.resolve(live.place.top) : workdirOf(this.options.root, cwd).then((workdir) => workdir?.top ?? null);
    void known.then(async (top) => {
      if (top === null) return;
      const branch = await this.branchOf(top);
      if (asked < live.followed || this.live.get(live.id) !== live || ended(live.status)) return;
      live.followed = asked;
      live.place = { cwd, top };
      let changed = false;
      if (this.record(live.id)?.workTop !== top) {
        this.options.store.updateCard(live.id, { workTop: top });
        changed = true;
      }
      this.parked.set(top, branch);
      if (live.workdir?.path !== top || live.workdir.branch !== branch) {
        live.workdir = { path: top, branch };
        changed = true;
      }
      if (changed) this.emit();
    }).catch((error: unknown) => console.error(`board: could not follow the workdir ${cwd}: ${String(error)}`));
  }

  private paste(live: Live): void {
    const message = live.outbox.shift();
    if (message === undefined) return;
    this.options.terminals.input(live.id, `${PASTE_START}${message}${PASTE_END}`);
    live.typing = setTimeout(() => {
      this.options.terminals.input(live.id, '\r');
      if (promptsOnEnter(live.engine)) this.entered(live, true);
      // The next message goes into a fresh input line, not the one the CLI is still sending.
      live.typing = live.outbox.length === 0 ? undefined : setTimeout(() => this.paste(live), SUBMIT_DELAY_MS);
    }, SUBMIT_DELAY_MS);
  }

  private entered(live: Live, typed: boolean): void {
    const card = this.record(live.id);
    if (card === undefined || ended(live.status)) return;
    const changed = this.prompted(card, live);
    this.hear({ cardId: live.id, signal: 'prompt', typed });
    if (changed) this.emit();
  }

  // claude's hook reports every prompt, a typed one too, clipped and a moment later.
  private echoed(live: Live, prompt: string | undefined): boolean {
    live.echoes = recent(live.echoes, Date.now());
    const said = squash(prompt ?? '');
    const at = said === '' ? -1 : live.echoes.findIndex((echo) => squash(echo.text).startsWith(said));
    if (at === -1) return false;
    live.echoes.splice(at, 1);
    return true;
  }

  // opencode reports no turn end: a quiet screen after work is one.
  private arm(live: Live): void {
    clearTimeout(live.quiet);
    live.quiet = setTimeout(() => {
      if (!this.step(live, 'quiet')) return;
      this.turnEnded(live);
      this.hear({ cardId: live.id, signal: 'turn-end' });
      this.emit();
    }, this.quietMs);
  }

  private signal(cardId: string, signal: StatusSignal): void {
    const live = this.live.get(cardId);
    if (live === undefined || !this.step(live, signal)) return;
    if (signal === 'exit') this.hear({ cardId, signal });
    if (!this.reloading.has(cardId)) this.emit();
  }

  private step(live: Live, signal: StatusSignal): boolean {
    const status = nextStatus(live.status, signal);
    if (status === live.status) return false;
    live.status = status;
    if (ended(status)) {
      clearTimeout(live.quiet);
      clearTimeout(live.asking);
      clearTimeout(live.typing);
      live.typing = undefined;
      live.outbox = [];
      this.dropToken(live);
    }
    return true;
  }

  // stop, delete, resume, restart, reload and an account switch of one card run one after another: none acts while another still waits for the process to go.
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
