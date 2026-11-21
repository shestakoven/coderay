import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AGENT_TERMINAL_ID, ENGINE_NAMES, parseModelId, type BackgroundAiStatus, type BoardClientMessage, type ChatPick, type ClientMessage,
  type EngineAccountsView, type EngineId, type EngineStatus, type MapSnapshot, type ModelInfo, type ServerMessage,
} from '@ide/protocol';
import { AccountLogin } from './accounts/account-login';
import { AccountError, AccountStore, claudeAccounts } from './accounts/account-store';
import { claudeLogin } from './accounts/claude-login';
import { codexLogin, codexLogout } from './accounts/codex-login';
import { answerProviders, opencodeLogin, type OpencodeProfiles } from './accounts/opencode-login';
import { AgentSession } from './agent/agent-session';
import { codexCommand } from './agent/codex/command';
import { opencodeCommand } from './agent/opencode/command';
import { hideSecrets } from './agent/codex/secrets';
import type { Engine } from './agent/engines/registry';
import { BoardControl } from './board/board-control';
import { boardEventRoute } from './board/board-event-route';
import { boardMcpRoute, type CardTools } from './board/board-mcp';
import { BoardSessions } from './board/board-sessions';
import { BoardError, BoardStore } from './board/board-store';
import { CardControlStore } from './board/card-control-store';
import { LaunchSettingsStore } from './board/launch-settings';
import { createExecutionRuntime } from './execution/runtime';
import { GitService } from './git/git-service';
import { computeFileEdges, unresolvedImports } from './graph/edges';
import { defaultIdeHome, projectDir, runDir } from './home';
import { startHub, type RunningHub } from './hub/hub';
import { followParent } from './hub/parent';
import { BlobStore } from './images/blob-store';
import { ImageRequests } from './images/image-requests';
import { Indexer } from './indexer/indexer';
import { createCAdapter, createCppAdapter } from './lang/c-family';
import { createCSharpAdapter } from './lang/csharp';
import { createPythonAdapter } from './lang/python';
import { createSwiftAdapter } from './lang/swift';
import { createTypeScriptAdapter } from './lang/typescript';
import type { LanguageAdapter } from './lang/types';
import { acquireCoreLock } from './lock';
import { takeNodeLauncher } from './node-exec';
import { descendants, isAlive, signal as sendSignal } from './os-process';
import { MapService } from './map/map-service';
import { OverviewService } from './map/overview';
import { buildSnapshot } from './map/snapshot';
import { classifyWarnings, IdentifierClassifier } from './c4/classify';
import { watchDeploy } from './c4/deploy';
import { buildC4 } from './c4/model';
import { claudeJsonPath } from './mcp/claude-code';
import { McpRegistry } from './mcp/registry';
import { movedOn } from './models/background-ai';
import { removeStaleModelDirs } from './models/claude-cli';
import { createModelProvider } from './models/provider';
import { PolicyStore } from './policy/policy';
import { listDirectories } from './project/browse';
import { spawnSuccessor } from './project/handover';
import { startLauncher, type RunningLauncher } from './project/launcher';
import { RecentProjects } from './project/recent';
import { takeLaunchToken } from './project/token';
import { projectBusy, successorArgs, validateProjectPath } from './project/switch';
import { ProgressReporter } from './progress';
import { routeClientMessage, type SettingsClientMessage } from './server/router';
import { startServer, type Reply, type RunningServer } from './server/server';
import { openStore } from './store/store';
import { TerminalService } from './terminal/terminal-service';

// IDE_DEFAULT_MODEL names the model a project's first chat starts with; without it the user picks one first.
function defaultModel(value: string | undefined): ChatPick | undefined {
  const ref = value ? parseModelId(value) : null;
  return ref && value ? { engine: ref.engine, modelChoice: value, effort: null } : undefined;
}

/**
 * Every engine's answer; or, once `ms` have passed and some engines have answered, theirs, with `waiting` naming the others' places
 * and `late` bringing every answer when the slow ones come. With none answered by then it waits for all, as an empty first answer would tell nothing.
 */
async function answeredBy<T>(answers: Promise<T>[], ms: number): Promise<{ answered: T[]; waiting: number[]; late: Promise<T[]> | null }> {
  const all = Promise.all(answers);
  const known: ({ value: T } | null)[] = answers.map(() => null);
  answers.forEach((answer, at) => void answer.then((value) => { known[at] = { value }; }, () => {}));
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<null>((resolveExpired) => { timer = setTimeout(resolveExpired, ms, null); });
  try {
    const every = await Promise.race([all, expired]);
    if (every !== null) return { answered: every, waiting: [], late: null };
  } finally {
    clearTimeout(timer);
  }
  const answered = known.flatMap((entry) => (entry ? [entry.value] : []));
  const waiting = known.flatMap((entry, at) => (entry ? [] : [at]));
  return answered.length === 0 ? { answered: await all, waiting: [], late: null } : { answered, waiting, late: all };
}

const { values } = parseArgs({
  options: {
    project: { type: 'string', multiple: true, default: [] },
    port: { type: 'string', default: '4317' },
    ui: { type: 'string' },
    'allow-origin': { type: 'string', multiple: true, default: [] },
    'ide-home': { type: 'string' },
    'token-stdin': { type: 'boolean', default: false },
    claude: { type: 'string', default: 'claude' },
    codex: { type: 'string', default: 'codex' },
    'no-codex': { type: 'boolean', default: false },
    opencode: { type: 'string', default: 'opencode' },
    'no-opencode': { type: 'boolean', default: false },
    'no-map-mcp': { type: 'boolean', default: false },
    'no-agent-search': { type: 'boolean', default: false },
    hub: { type: 'boolean', default: false },
    'exit-with-parent': { type: 'boolean', default: false },
  },
});
const exitWithParent = values['exit-with-parent'];
const HUB_OWNS_PROJECTS = 'This core runs inside CodeRay hub: open and close projects through the hub.';
const PARENT_GONE_DEADLINE_MS = 10_000;
const SHUTDOWN_DEADLINE_MS = 30_000;
const SLOW_ENGINE_MS = 3_000;

const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`CodeRay core: invalid --port "${values.port}"`);
  process.exit(1);
}

const home = resolve(values['ide-home'] ?? defaultIdeHome());
if (exitWithParent) {
  // Once the hub is gone its ends of stdout and stderr are closed too; a log line must not crash the shutdown.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
}
// Set once project mode can shut down in order; before that a vanished hub means a plain exit.
let stopForParent: (() => void) | undefined;
const leaveWithParent = (): void => {
  // With the hub gone nobody sweeps what this core started and its own shutdown leaves behind (an agent's background jobs).
  const tree = descendants(process.pid);
  process.once('exit', () => {
    for (const pid of tree) if (isAlive(pid)) sendSignal(pid, 'SIGKILL');
  });
  // process.exit, unlike a signal, runs the 'exit' handlers: this sweep and the lock release.
  if (!stopForParent) process.exit(1);
  setTimeout(() => process.exit(1), PARENT_GONE_DEADLINE_MS).unref();
  stopForParent();
};
const stdinToken = exitWithParent ? await followParent(process.stdin, leaveWithParent) : values['token-stdin'] ? readFileSync(0, 'utf8').trim() : '';
const token = values['token-stdin'] ? stdinToken || randomBytes(24).toString('base64url') : takeLaunchToken(process.env, () => randomBytes(24).toString('base64url'));
takeNodeLauncher();

if (values.hub) {
  let hub: RunningHub;
  try {
    hub = await startHub({
      port,
      token,
      staticDir: values.ui ? resolve(values.ui) : undefined,
      allowedOrigins: values['allow-origin'],
      home,
      projects: values.project.map((path) => resolve(path)),
      child: {
        claude: values.claude, codex: values['no-codex'] ? null : values.codex, opencode: values['no-opencode'] ? null : values.opencode,
        noMapMcp: values['no-map-mcp'], noAgentSearch: values['no-agent-search'],
      },
    });
  } catch (error) {
    console.error(`CodeRay core failed to start: ${(error as Error).message}`);
    process.exit(1);
  }
  console.log(`CodeRay core: hub · CodeRay home: ${home}`);
  // Under the app the token comes over stdin and the window gets it from the app; the log must not carry it.
  if (!exitWithParent) {
    if (values.ui) console.log(`  open: http://127.0.0.1:${hub.port}/#token=${token}`);
    for (const origin of values['allow-origin']) console.log(`  dev UI: ${origin}/#token=${token}`);
  }
  // The app quitting closes the hub's stdin right after its SIGTERM; the cores must still stop in order, not be swept.
  stopForParent = () => void hub.close().then(() => process.exit(0));
  await new Promise<void>((resolveStop) => {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => void hub.close().then(resolveStop));
  });
  process.exit(0);
}

if (values.project.length === 0) {
  let launcher: RunningLauncher;
  try {
    launcher = await startLauncher({
      port,
      token,
      staticDir: values.ui ? resolve(values.ui) : undefined,
      allowedOrigins: values['allow-origin'],
      home,
      handover: (root, boundPort) => spawnSuccessor(successorArgs(process.argv.slice(2), root, boundPort), token),
    });
  } catch (error) {
    console.error(`CodeRay core failed to start: ${(error as Error).message}`);
    process.exit(1);
  }
  console.log('CodeRay core: no project open');
  if (values.ui) console.log(`  open: http://127.0.0.1:${launcher.port}/#token=${token}`);
  for (const origin of values['allow-origin']) console.log(`  dev UI: ${origin}/#token=${token}`);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => void launcher.close());
  try {
    await launcher.finished;
  } catch (error) {
    console.error(`CodeRay core could not open the project: ${(error as Error).message}`);
    process.exit(1);
  }
  process.exit(0);
}

const projectArg = resolve(values.project.at(-1) ?? '.');
let root: string;
try {
  root = realpathSync.native(projectArg);
  if (!statSync(root).isDirectory()) throw new Error('not a directory');
} catch {
  console.error(`CodeRay core: project directory not found: ${projectArg}`);
  process.exit(1);
}
const projectName = basename(root);

const lock = acquireCoreLock(projectDir(home, root));
if (!lock.acquired) {
  console.error(`CodeRay core: another CodeRay core (pid ${lock.holder}) is already running for ${root}.`);
  console.error(`  Stop it first, or delete ${lock.path} if that process is not a CodeRay core.`);
  process.exit(1);
}
// An exit that skips the shutdown (the hub vanishing during startup, a second Ctrl+C) must not leave the lock behind.
process.once('exit', () => lock.release());
const recent = new RecentProjects(home);
recent.add(root);

try {
  const store = openStore(projectDir(home, root));
  const policy = new PolicyStore({ home, root });
  const shell = process.env.SHELL ?? '/bin/zsh';
  const terminals = new TerminalService({ root, shell });
  const boardStore = new BoardStore({ path: join(projectDir(home, root), 'board.json') });
  const launchSettings = new LaunchSettingsStore({ home, root });
  let server: RunningServer | undefined;
  const listeningPort = (): number => {
    if (!server) throw new Error('CodeRay core is not listening yet');
    return server.port;
  };
  let snapshot: MapSnapshot | undefined;
  let session: AgentSession | undefined;
  let indexer: Indexer | undefined;
  // --no-codex, --no-opencode: a core for tests and the e2e, which never run the real codex or opencode.
  const codex = values['no-codex'] ? undefined : codexCommand(values.codex);
  const opencode = values['no-opencode'] ? undefined : opencodeCommand(values.opencode);
  // A profile keeps everything in its directory: removing that removes it.
  const opencodeAccounts = opencode ? new AccountStore({ home, engine: 'opencode', logout: async () => {} }) : undefined;
  const accountStores: Partial<Record<EngineId, AccountStore>> = {
    claude: claudeAccounts(home, values.claude),
    ...(codex ? { codex: new AccountStore({ home, engine: 'codex', logout: codexLogout(() => codex) }) } : {}),
    ...(opencodeAccounts ? { opencode: opencodeAccounts } : {}),
  };
  const accounts = accountStores.claude!;
  const boardSecret = randomBytes(24).toString('base64url');
  const cardTools = (cardId: string): CardTools | null => {
    if (!Object.hasOwn(boardStore.read().cards, cardId)) return null;
    return {
      ...boardControl.toolsFor(cardId),
      setTitle: (title) => {
        if (boardStore.read().cards[cardId]?.titleSource === 'owner') return false;
        try {
          boardStore.updateCard(cardId, { title, titleSource: 'prompt' });
        } catch (error) {
          if (error instanceof BoardError) return false;
          throw error;
        }
        publishBoard();
        return true;
      },
    };
  };
  // Its callbacks run on requests to the listening server, after the board below exists.
  const boardMcp = boardMcpRoute({ cardOf: (token) => boards.cardOfToken(token), toolsFor: cardTools, onConnected: (cardId) => boards.connected(cardId) });
  const boards = new BoardSessions({
    root,
    store: boardStore,
    settings: launchSettings,
    terminals,
    accounts: accountStores,
    commands: { claude: { command: values.claude, args: [] }, ...(codex ? { codex } : {}), ...(opencode ? { opencode } : {}), shell },
    runDir: runDir(home),
    // Read when a card starts, which only a client of the listening server can ask for.
    hookTarget: { secret: boardSecret, get url() { return `http://127.0.0.1:${listeningPort()}/board-event`; } },
    mcpUrl: () => `http://127.0.0.1:${listeningPort()}${boardMcp.path}`,
    onTokenDropped: (cardId) => {
      boardMcp.closeKey(cardId).catch((error: unknown) => console.error(`board-mcp: could not close the sessions of card ${cardId}: ${String(error)}`));
    },
    control: (cardId) => boardControl.control(cardId),
    pending: (cardId) => boardControl.pending(cardId),
  });
  const boardControl = new BoardControl({
    root,
    store: new CardControlStore({ path: join(projectDir(home, root), 'board-control.json') }),
    sessions: boards,
    indexed: () => new Set(indexer?.files().map((file) => file.path) ?? []),
    edges: () => snapshot?.fileEdges ?? [],
    indexReady: () => snapshot !== undefined,
    // Cards start only on a client's request, once the runtime below exists.
    shadow: () => rt.shadow(),
    notify: (message) => server?.broadcast({ type: 'board.error', requestId: null, message }),
  });
  // The board the clients were last sent; it names the cards whose terminals belong to the board.
  let board = boards.view();
  const publishBoard = (view = boards.view()): void => {
    board = view;
    server?.broadcast({ type: 'board.snapshot', board: view });
  };
  boards.onChange(publishBoard);
  boardControl.onChange(() => publishBoard());
  const isCard = (id: string): boolean => Object.hasOwn(board.cards, id);
  // Registered before the clients' broadcast: a throw here would keep terminal.exit from the clients.
  terminals.onMessage((message) => {
    try {
      if (message.type === 'terminal.output') boards.output(message.id, message.data);
      else if (message.type === 'terminal.exit') boards.exited(message.id, message.code);
    } catch (error) {
      console.error(`board: could not follow a terminal: ${String(error)}`);
    }
  });
  const login = new AccountLogin({
    engines: {
      claude: { store: accounts, flow: claudeLogin(values.claude) },
      ...(codex && accountStores.codex ? { codex: { store: accountStores.codex, flow: codexLogin(() => codex, runDir(home)) } } : {}),
      ...(opencodeAccounts ? { opencode: { store: opencodeAccounts, flow: opencodeLogin() } } : {}),
    },
    onChange: () => {
      try {
        server?.broadcast(settingsSnapshot());
      } catch (error) {
        console.error('CodeRay core: could not send the settings', error);
      }
    },
  });
  // One engines probe serves the engines list, Settings and the background AI's pick: statusOf is its latest answer per engine.
  const latestStatus = new Map<EngineId, Promise<EngineStatus>>();
  const probeStatus = (engine: Engine): Promise<EngineStatus> => {
    const pending = engine.status();
    latestStatus.set(engine.id, pending);
    return pending;
  };
  const statusOf = (engine: Engine): Promise<EngineStatus> => latestStatus.get(engine.id) ?? probeStatus(engine);
  // The engines and refreshEngines are defined below; the provider calls them only once the core has started.
  const models = createModelProvider({ home, engines: () => agent.engines.all(), status: statusOf, recheck: () => refreshEngines() });
  // The latest full answers of the engines probe and of the model lists, for Settings.
  let lastEngines: EngineStatus[] = [];
  let lastModels: ModelInfo[] = [];
  let languageAdapters: LanguageAdapter[] = [];
  const rt = createExecutionRuntime({
    root, home, store,
    policy: () => policy.effective(),
    components: () => (snapshot?.components ?? []).map(({ id, name, files, globs }) => ({ id, name, files, globs })),
    map: values['no-map-mcp'] ? undefined : () => snapshot ?? null,
    search: values['no-agent-search']
      ? undefined
      : async (query, limit) => (mapService ? mapService.search(query, limit) : { ok: false, error: 'The project map is not ready yet.' }),
    port: listeningPort,
    shadowDir: join(projectDir(home, root), 'shadow.git'),
    provider: models,
    files: () => indexer?.files() ?? [],
    adapters: () => languageAdapters,
    notice: (text) => (session ? session.notice(text) : console.warn(text)),
  });
  const git = new GitService({ root, ideWrites: rt.ideWrites, agentBusy: () => rt.agentBusy() });
  const registry = new McpRegistry({
    home, root, builtins: () => ({ idecore: rt.gate.mcpEntry() }),
    expectWrite: (rel, hash) => rt.ideWrites.expect(rel, hash),
    claudeJsonPath: () => claudeJsonPath(accounts.homeDir(accounts.activeId())),
  });
  const agent = new AgentSession({
    root, home, store,
    claude: { command: values.claude, args: [] },
    ...(codex ? { codex } : {}),
    ...(opencode ? { opencode } : {}),
    accounts: accountStores,
    defaultModel: defaultModel(process.env.IDE_DEFAULT_MODEL),
    mcpServers: () => registry.sessionServers(),
    ...rt.sessionOptions,
    canLeave: () => rt.canLeave(),
    terminalInput: (data) => terminals.input(AGENT_TERMINAL_ID, data),
  });
  session = agent;
  rt.attach(agent);
  const images = new ImageRequests({ root, blobs: new BlobStore(projectDir(home, root)) });
  // A closed agent terminal ends its terminal mode once claude is gone, so the chat never runs a second claude beside it.
  terminals.onMessage((message) => {
    if (message.type === 'terminal.exit' && message.id === AGENT_TERMINAL_ID) agent.terminalClosed();
  });
  await agent.start();
  // Checking a large project's files takes a while: the core listens meanwhile. What starts the agent or changes the current chat
  // waits for it, because the check records what it finds into the chat that is current when it ends.
  let watched = false;
  const watching = (async (): Promise<void> => {
    try {
      await rt.start();
      // The dev shell reloads the core on every code edit, which kills the agent that made the edit.
      if (process.env.IDE_AUTO_RESUME === '1' && agent.startedFromCrash()) {
        try {
          agent.send('[CodeRay] CodeRay core restarted to load new code and your process ended with it. Continue where you stopped.', { fromUser: false });
        } catch (error) {
          agent.notice(`The agent could not be resumed after the reload (${(error as Error).message}).`);
        }
      }
    } catch (error) {
      agent.notice(`CodeRay could not start watching the project files (${(error as Error).message}), so the agent will not start.`);
    } finally {
      watched = true;
    }
  })();

  const accountViews = (): EngineAccountsView[] => agent.engines.all().flatMap((engine) => {
    const store = accountStores[engine.id];
    return store ? [{ engine: engine.id, ...store.list() }] : [];
  });
  const accountsOf = (engine: EngineId): AccountStore => {
    const store = accountStores[engine];
    if (!store) throw new AccountError(`${ENGINE_NAMES[engine]} has no accounts in this CodeRay.`);
    return store;
  };
  const settingsSnapshot = (): ServerMessage => ({
    type: 'settings.snapshot',
    settings: {
      ...registry.view(), policy: policy.view(), accounts: { ...accounts.list(), engines: accountViews(), login: login.view() },
      backgroundAi: models.view(lastEngines, lastModels),
    },
  });
  const plansSnapshot = (): ServerMessage => ({ type: 'plans.snapshot', plans: rt.gate.plans.plans() });
  const gateSnapshot = (): ServerMessage => ({ type: 'gate.snapshot', prompts: rt.gate.gate.pending() });
  const sessionsSnapshot = (): ServerMessage => ({ type: 'sessions.snapshot', ...agent.listChats(), next: agent.nextPick() });
  const broadcastSessions = (): void => {
    try {
      server?.broadcast(sessionsSnapshot());
    } catch (error) {
      console.error('CodeRay core: could not list the chats', error);
    }
  };

  const changeSettings = async (message: SettingsClientMessage): Promise<void> => {
    switch (message.type) {
      case 'mcp.save':
        registry.save(message.level, message.name, message.entry, message.previousName);
        return;
      case 'mcp.remove':
        registry.remove(message.level, message.name);
        return;
      case 'mcp.approve':
        registry.approve(message.name, message.entryHash);
        return;
      case 'mcp.confirm-external-edits':
        registry.confirmExternalEdits(message.fileHashes);
        return;
      case 'policy.save':
        policy.save(message.level, message.policy);
        return;
      case 'policy.confirm-external-edits':
        policy.confirmExternalEdits(message.hashes);
        return;
      case 'account.login.start':
        login.start(message.engine ?? 'claude', message.method ?? 'browser', message.apiKey ?? null);
        return;
      case 'account.login.code':
        login.submitCode(message.code);
        return;
      case 'account.login.cancel':
        login.cancel();
        return;
      case 'account.select': {
        const engine = message.engine ?? 'claude';
        await changeAccount(engine, () => accountsOf(engine).setActive(message.id));
        return;
      }
      case 'account.remove': {
        const engine = message.engine ?? 'claude';
        await changeAccount(engine, () => accountsOf(engine).remove(message.id));
        return;
      }
      case 'background-ai.save':
        // The parser checked the choice's shape; only the core knows which engines it runs.
        if (message.choice.mode === 'engine' && agent.engines.get(message.choice.engine) === undefined) throw new Error('That background AI choice is not valid.');
        models.setChoice(message.choice);
        return;
      case 'background-ai.onboarded':
        models.setOnboarded(message.onboarded === true);
        return;
    }
  };
  // The windows hear of an applied change even when restarting the agent after it fails.
  const changeAccount = async (engine: EngineId, change: () => void | Promise<void>): Promise<void> => {
    let applied = false;
    try {
      await agent.changeAccount(engine, async () => {
        await change();
        applied = true;
      });
    } finally {
      if (applied) refreshEngines();
    }
  };

  let closing: Promise<void> | undefined;
  let afterClose: (() => Promise<void>) | undefined;
  let mapService: MapService | undefined;
  let classifier: IdentifierClassifier | undefined;
  let overviews: OverviewService | undefined;
  let deployWatch: { close(): Promise<void> } | undefined;
  const progress = new ProgressReporter((current) => server?.broadcast({ type: 'map.progress', progress: current }));

  // Each engine's list is kept once it names a model; one that failed or named none is asked again next time, without the others,
  // and one engine that cannot list its models never empties the others' lists. A failure is logged once until the engine lists again.
  const engineModels = new Map<EngineId, Promise<ModelInfo[]>>();
  const unlisted = new Set<EngineId>();
  const modelsOf = (engine: Engine): Promise<ModelInfo[]> => {
    const known = engineModels.get(engine.id);
    if (known) return known;
    const forget = (): void => {
      if (engineModels.get(engine.id) === pending) engineModels.delete(engine.id);
    };
    const pending: Promise<ModelInfo[]> = engine.listModels().then(
      (list) => {
        unlisted.delete(engine.id);
        if (list.length === 0) forget();
        return list;
      },
      (error: unknown) => {
        forget();
        if (!unlisted.has(engine.id)) console.error(`CodeRay core: could not list the ${ENGINE_NAMES[engine.id]} models (${hideSecrets((error as Error).message)})`);
        unlisted.add(engine.id);
        return [];
      },
    );
    engineModels.set(engine.id, pending);
    return pending;
  };
  let refreshes = 0;
  // The engines and the models each go out once every engine has answered, or after SLOW_ENGINE_MS with the engines that have, so a
  // slow engine (a codex that hangs) never holds Claude's back; the full list follows to every window unless a later change sent newer.
  // Every full answer of the latest change is kept for Settings, and the background AI compares the states with those its pick saw.
  const sendEngines = (first: (message: ServerMessage) => void): void => {
    const generation = refreshes;
    const late = (message: ServerMessage): void => {
      if (generation === refreshes) server?.broadcast(message);
    };
    const keep = (update: () => void): void => {
      if (generation !== refreshes) return;
      update();
      server?.broadcast(settingsSnapshot());
    };
    const keepEngines = (engines: EngineStatus[]): void => keep(() => {
      lastEngines = engines;
      models.enginesChanged(engines);
    });
    void answeredBy(agent.engines.all().map(probeStatus), SLOW_ENGINE_MS)
      .then(({ answered, late: rest }) => {
        first({ type: 'engines.snapshot', engines: answered });
        if (rest === null) keepEngines(answered);
        return rest?.then((engines) => {
          keepEngines(engines);
          late({ type: 'engines.snapshot', engines });
        });
      })
      .catch((error: unknown) => console.error('CodeRay core: could not check the engines', error));
    const engines = agent.engines.all();
    const modelsSnapshot = (lists: ModelInfo[][], pending: EngineId[]): ServerMessage => {
      const failed = engines.filter((engine) => !pending.includes(engine.id) && unlisted.has(engine.id)).map((engine) => engine.id);
      return { type: 'models.snapshot', models: lists.flat(), ...(pending.length === 0 ? {} : { pending }), ...(failed.length === 0 ? {} : { failed }) };
    };
    const keepModels = (lists: ModelInfo[][]): void => keep(() => {
      lastModels = lists.flat();
    });
    void answeredBy(engines.map(modelsOf), SLOW_ENGINE_MS)
      .then(({ answered, waiting, late: rest }) => {
        first(modelsSnapshot(answered, waiting.map((at) => engines[at]!.id)));
        if (rest === null) keepModels(answered);
        return rest?.then((lists) => {
          keepModels(lists);
          late(modelsSnapshot(lists, []));
        });
      })
      .catch((error: unknown) => console.error('CodeRay core: could not list the models', error));
  };
  // An account change can sign an engine in or out and change its models, so every window gets both again, from the latest change only.
  const refreshEngines = (): void => {
    const generation = ++refreshes;
    engineModels.clear();
    latestStatus.clear();
    sendEngines((message) => {
      if (generation === refreshes) server?.broadcast(message);
    });
    // After sendEngines started the probe, which the pick reads through statusOf: the other order would probe twice.
    models.refresh();
  };
  const profiles: OpencodeProfiles | null = opencode && opencodeAccounts ? { command: opencode, runDir: runDir(home), store: opencodeAccounts, refreshEngines } : null;

  // Off → ready, or another engine or model, asks the map, the overview, the summaries and the names again; a `checking` between two states changes nothing.
  let settled: BackgroundAiStatus | null = null;
  models.onChange((status) => {
    mapService?.publishNow();
    server?.broadcast(settingsSnapshot());
    if (status.state === 'checking') return;
    if (movedOn(settled, status)) {
      mapService?.resumeGrouping();
      overviews?.retryFailed();
      rt.summarizer.resume();
      classifier?.resume();
    }
    settled = status;
  });
  // One probe at startup serves the pick and the first-run screen; Off once answered needs neither, and starts no engine.
  if (models.choice().mode === 'off' && models.onboarded()) models.refresh();
  else refreshEngines();

  // A refusal reaches the owner as it is; a failure of the core's own is logged, and the owner asked to try again.
  const toOwner = (failure: unknown, request: string): string => {
    if (failure instanceof BoardError) return failure.message;
    console.error(`board: could not answer ${request}: ${String(failure)}`);
    return 'Something went wrong. Try again.';
  };

  const handleBoard = async (message: BoardClientMessage, reply: Reply): Promise<void> => {
    try {
      switch (message.type) {
        case 'board.session.new': {
          const { requestId, columnId, engine, accountId, model, cols, rows } = message;
          const cardId = await boards.start(columnId, { engine, accountId, model }, cols, rows);
          reply({ type: 'board.session.started', requestId, cardId });
          return;
        }
        case 'board.session.resume':
          await boards.resume(message.cardId, message.cols, message.rows);
          reply({ type: 'board.session.started', requestId: message.requestId, cardId: message.cardId });
          return;
        case 'board.session.restart':
          await boards.restart(message.cardId, message.cols, message.rows);
          reply({ type: 'board.session.started', requestId: message.requestId, cardId: message.cardId });
          return;
        case 'board.session.reload':
          await boards.reload(message.cardId, message.cols, message.rows);
          reply({ type: 'board.session.started', requestId: message.requestId, cardId: message.cardId });
          return;
        case 'board.session.switch-account':
          await boards.switchAccount(message.cardId, message.accountId, message.cols, message.rows);
          reply({ type: 'board.session.started', requestId: message.requestId, cardId: message.cardId });
          return;
        case 'board.session.stop':
          await boards.stop(message.cardId);
          return;
        case 'board.card.delete':
          await boards.deleteCard(message.cardId);
          boardControl.remove(message.cardId);
          return;
        case 'board.card.seen':
          boards.seen(message.cardId);
          return;
        case 'launch.settings.save':
          launchSettings.save(message.level, message.settings);
          server?.broadcast({ type: 'launch.settings', view: launchSettings.view() });
          return;
        case 'board.column.add':
          boardStore.addColumn(message.name);
          break;
        case 'board.column.rename':
          boardStore.renameColumn(message.columnId, message.name);
          break;
        case 'board.column.move':
          boardStore.moveColumn(message.columnId, message.toIndex);
          break;
        case 'board.column.delete':
          boardStore.deleteColumn(message.columnId);
          break;
        case 'board.card.move':
          boardStore.moveCard(message.cardId, message.columnId, message.toIndex);
          break;
        case 'board.card.rename':
          boardStore.updateCard(message.cardId, { title: message.title, titleSource: 'owner' });
          break;
        case 'board.card.color':
          boardStore.updateCard(message.cardId, { color: message.color });
          break;
      }
      publishBoard();
    } catch (error) {
      reply({ type: 'board.error', requestId: 'requestId' in message ? message.requestId : null, message: error instanceof Error ? error.message : String(error) });
      // The clients moved or removed the card already; the board they get back puts it where the store has it.
      try {
        publishBoard();
      } catch (cause) {
        console.error(`board: could not publish the board: ${String(cause)}`);
      }
    }
  };

  const handle = async (message: ClientMessage, reply: Reply): Promise<void> => {
    switch (message.type) {
      case 'chat.send':
        if (!watched) agent.notice('Checking the project files first; the agent starts when that is done.');
        await watching;
        agent.send(message.text, { images: message.images });
        broadcastSessions();
        return;
      case 'chat.stop':
        agent.stop();
        return;
      case 'task.stop':
        agent.stopTask(message.id);
        return;
      case 'session.restart':
        await agent.restart();
        return;
      case 'map.regroup':
        void mapService?.regroup();
        return;
      case 'map.overview':
        overviews?.rebuild();
        return;
      case 'session.new':
        await watching;
        await agent.newSession(message.modelChoice === undefined ? null : { modelChoice: message.modelChoice, effort: message.effort ?? null });
        broadcastSessions();
        return;
      case 'session.list':
        reply(sessionsSnapshot());
        return;
      case 'models.list':
        // The status check runs claude each time; the cached models never wait for it.
        sendEngines(reply);
        return;
      case 'session.switch':
        await watching;
        await agent.switchSession(message.id);
        return;
      case 'session.rename':
        agent.renameSession(message.id, message.title);
        return;
      case 'session.delete':
        await watching;
        await agent.deleteSession(message.id);
        broadcastSessions();
        return;
      case 'session.delete-all':
        await watching;
        await agent.deleteAllSessions();
        broadcastSessions();
        return;
      case 'session.configure':
        await agent.configure(message.modelChoice, message.effort);
        broadcastSessions();
        return;
      case 'prompt.answer':
        agent.answerPrompt(message.requestId, message.answer);
        return;
      case 'image.get':
        await images.handle(message, reply);
        return;
      case 'plan.answer':
        rt.gate.plans.answer(message.planId, message.version, message.answer);
        return;
      case 'gate.answer':
        rt.gate.gate.answer(message.promptId, message.answer);
        return;
      case 'settings.get':
        reply(settingsSnapshot());
        return;
      case 'account.providers':
      case 'account.provider.set':
      case 'account.provider.remove':
        await answerProviders(message, profiles, reply);
        return;
      case 'terminal.open':
        // A card's terminal opens and closes with its session: board.session.resume, board.session.restart, board.session.reload, board.session.stop, board.card.delete.
        if (isCard(message.id)) return;
        if (message.kind === 'agent') {
          await watching;
          const launch = await agent.terminalLaunch();
          if (!launch) return;
          try {
            terminals.open(AGENT_TERMINAL_ID, message.cols, message.rows, launch);
          } catch (error) {
            agent.terminalClosed();
            throw error;
          }
          return;
        }
        terminals.open(message.id, message.cols, message.rows);
        return;
      case 'terminal.input':
        if (message.id === AGENT_TERMINAL_ID) agent.terminalTyped(message.data);
        if (isCard(message.id)) boards.input(message.id, message.data);
        else terminals.input(message.id, message.data);
        return;
      case 'terminal.resize':
        terminals.resize(message.id, message.cols, message.rows);
        return;
      case 'terminal.close':
        if (isCard(message.id)) return;
        if (message.id !== AGENT_TERMINAL_ID) {
          void terminals.close(message.id);
          return;
        }
        await terminals.close(message.id);
        agent.terminalClosed();
        return;
      case 'board.column.add':
      case 'board.column.rename':
      case 'board.column.move':
      case 'board.column.delete':
      case 'board.card.move':
      case 'board.card.rename':
      case 'board.card.color':
      case 'board.card.delete':
      case 'board.card.seen':
      case 'board.session.new':
      case 'board.session.resume':
      case 'board.session.restart':
      case 'board.session.reload':
      case 'board.session.switch-account':
      case 'board.session.stop':
      case 'launch.settings.save':
        await handleBoard(message, reply);
        return;
      case 'board.plan.answer':
      case 'board.review.answer':
      case 'board.review.refresh': {
        let error: string | null = null;
        try {
          if (message.type === 'board.plan.answer') boardControl.answerPlan(message.cardId, message.planId, message.revision, message.answer);
          else if (message.type === 'board.review.answer') boardControl.answerReview(message.cardId, message.reviewId, message.answer);
          else await boardControl.refresh(message.cardId);
        } catch (failure) {
          error = toOwner(failure, `${message.type} of card ${message.cardId}`);
        }
        reply({ type: 'board.control.result', requestId: message.requestId, error });
        return;
      }
      case 'board.review.diff': {
        const { requestId, cardId, path } = message;
        try {
          reply({ type: 'board.review.result', requestId, error: null, diff: await boardControl.diff(cardId, path) });
        } catch (failure) {
          reply({ type: 'board.review.result', requestId, error: `Could not read the diff: ${toOwner(failure, `board.review.diff of card ${cardId}`)}` });
        }
        return;
      }
      case 'fs.list':
        reply({ type: 'fs.list.result', requestId: message.requestId, ...listDirectories(message.path, homedir()) });
        return;
      case 'project.open': {
        if (exitWithParent) {
          reply({ type: 'project.open.result', requestId: message.requestId, error: HUB_OWNS_PROJECTS });
          return;
        }
        const target = validateProjectPath(message.path);
        let error = 'error' in target ? target.error : target.root === root ? 'That project is already open.' : null;
        if (error === null && !('error' in target)) error = projectBusy(home, target.root);
        reply({ type: 'project.open.result', requestId: message.requestId, error });
        if (error !== null || 'error' in target) return;
        recent.add(target.root);
        const args = successorArgs(process.argv.slice(2), target.root, running.port);
        afterClose = () => spawnSuccessor(args, token);
        closing ??= shutdown();
        return;
      }
      case 'project.close': {
        if (exitWithParent) {
          reply({ type: 'project.close.result', requestId: message.requestId, error: HUB_OWNS_PROJECTS });
          return;
        }
        reply({ type: 'project.close.result', requestId: message.requestId, error: null });
        const args = successorArgs(process.argv.slice(2), null, running.port);
        afterClose = () => spawnSuccessor(args, token);
        closing ??= shutdown();
        return;
      }
      default:
        await routeClientMessage(message, {
          history: (history) => rt.history.handle(history, reply),
          git: (message) => git.handle(message, reply),
          settings: async (settings) => {
            let error: string | null = null;
            try {
              await changeSettings(settings);
            } catch (failure) {
              error = (failure as Error).message;
            }
            reply({ type: 'settings.result', requestId: settings.requestId, error });
            server?.broadcast(settingsSnapshot());
          },
          unknown: (type) => reply({ type: 'error', message: `Unknown message type "${type}".` }),
        });
    }
  };

  const gitGreeting = (): ServerMessage[] => {
    const status = git.snapshot();
    return status ? [{ type: 'git.snapshot', status }] : [];
  };
  const running = await startServer({
    port,
    token,
    staticDir: values.ui ? resolve(values.ui) : undefined,
    allowedOrigins: values['allow-origin'],
    snapshot: () => snapshot ?? null,
    routes: [...rt.gate.routes, boardEventRoute({ secret: boardSecret, onEvent: (event) => boards.event(event) }), boardMcp],
    greeting: () => [
      { type: 'project.info', info: { root, name: projectName, home: homedir(), recent: recent.list() } },
      { type: 'map.progress', progress: progress.get() },
      { type: 'session.snapshot', state: agent.state() },
      sessionsSnapshot(),
      plansSnapshot(),
      gateSnapshot(),
      settingsSnapshot(),
      { type: 'history.snapshot', history: rt.history.snapshot() },
      ...gitGreeting(),
      { type: 'terminal.snapshot', terminals: terminals.snapshot() },
      { type: 'board.snapshot', board: boards.view() },
      { type: 'launch.settings', view: launchSettings.view() },
    ],
    onClientMessage: (message, reply) => {
      if (closing) {
        reply({ type: 'error', message: 'The CodeRay core is shutting down.' });
        return;
      }
      handle(message, reply).catch((error: unknown) => reply({ type: 'error', message: (error as Error).message }));
    },
  });
  server = running;
  agent.onMessage((message) => {
    running.broadcast(message);
    git.checkBusy();
    if (message.type !== 'session.snapshot') return;
    git.poke();
    running.broadcast(plansSnapshot());
    broadcastSessions();
  });
  agent.onTurnClosed(() => {
    broadcastSessions();
    git.checkBusy();
  });
  agent.onTitleChanged(broadcastSessions);
  agent.onProcessExit(broadcastSessions);
  rt.gate.plans.onChange((plans) => {
    running.broadcast({ type: 'plans.snapshot', plans });
    git.poke();
  });
  rt.gate.gate.onChange((prompts) => running.broadcast({ type: 'gate.snapshot', prompts }));
  rt.history.onPatch((patch) => running.broadcast({ type: 'history.patch', patch }));
  rt.history.onReset(() => running.broadcast({ type: 'history.snapshot', history: rt.history.snapshot() }));
  terminals.onMessage((message) => running.broadcast(message));
  git.onStatus((status) => running.broadcast({ type: 'git.snapshot', status }));
  git.start();

  const shutdown = async (): Promise<void> => {
    // Every step has its own limit, yet one that never settles must not keep a stopped core alive.
    let step = 'the agent terminal';
    setTimeout(() => {
      console.error(`CodeRay core: the shutdown is stuck at ${step}; exiting anyway.`);
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS).unref();
    login.cancel();
    // The agent, in the chat or in its terminal, stops before the watcher, so its last writes are still judged.
    await terminals.close(AGENT_TERMINAL_ID);
    agent.terminalClosed();
    // Each card's stop waits for a resume still in flight, whose new process closeAll would miss.
    const stoppingBoards = Promise.allSettled(Object.keys(boards.view().cards).map((cardId) => boards.stop(cardId)));
    const closingTerminals = terminals.closeAll();
    step = 'the agent and the watcher';
    await rt.close();
    await git.close();
    progress.stop();
    classifier?.stop();
    overviews?.stop();
    step = 'the deploy watch';
    await deployWatch?.close();
    const stopping = mapService?.stop();
    step = 'the models';
    await models.close();
    step = 'the map';
    await stopping;
    step = 'the indexer';
    await indexer?.stop();
    step = 'the terminals';
    await closingTerminals;
    await stoppingBoards;
    await boardMcp.close();
    step = 'the server';
    await running.close();
    step = 'the successor';
    store.close();
    lock.release();
    await afterClose?.();
    process.exit(0);
  };
  const stop = (): void => {
    // A stop request during a project switch or close means the user wants out: no successor must outlive it.
    afterClose = undefined;
    closing ??= shutdown();
  };
  let firstInterrupt = 0;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (signal === 'SIGINT') {
        if (firstInterrupt && Date.now() - firstInterrupt > 1000) process.exit(130);
        firstInterrupt ||= Date.now();
      }
      stop();
    });
  }
  stopForParent = stop;

  console.log(`CodeRay core: ${root}`);
  console.log(`  agent: ${values.claude} · control mode ${policy.effective().mode} · CodeRay home: ${home}`);
  // Under the hub these addresses would carry this core's token next to the hub's origin; the hub hands them to the UI instead.
  if (!exitWithParent) {
    if (values.ui) console.log(`  open: http://127.0.0.1:${running.port}/#token=${token}`);
    for (const origin of values['allow-origin']) console.log(`  dev UI: ${origin}/#token=${token}`);
  }

  progress.set({ indexing: { indexed: 0 } });
  const adapters = await Promise.all([
    createTypeScriptAdapter(root),
    createPythonAdapter(),
    createCAdapter(),
    createCppAdapter(),
    createCSharpAdapter(),
    createSwiftAdapter(),
  ]);
  languageAdapters = adapters;
  const index = new Indexer({ root, adapters, onProgress: (indexed) => progress.set({ indexing: { indexed } }) });
  indexer = index;
  await index.start();
  progress.set({ indexing: null });
  await removeStaleModelDirs(runDir(home));

  // A shutdown that began while indexing must not start the map service, whose model calls it could no longer stop.
  if (!closing) {
    let files = index.files();
    let edges = computeFileEdges(files, adapters);
    let unresolved = unresolvedImports(files, adapters);
    let version = 0;
    const names = new IdentifierClassifier({
      model: models.fast,
      cachePath: join(home, 'c4-classification.json'),
      onChange: () => {
        if (snapshot) publish();
      },
    });
    classifier = names;
    const overview = new OverviewService({
      model: models.fast,
      stateDir: projectDir(home, root),
      projectName,
      onChange: () => {
        if (snapshot) publish();
      },
    });
    overviews = overview;
    const service = new MapService({
      root,
      projectName,
      stateDir: projectDir(home, root),
      reasoning: models.reasoning,
      embed: models.embed,
      isAgentIdle: () => agent.isIdle(),
      expectWrite: (rel, hash) => rt.ideWrites.expect(rel, hash),
      onChange: () => publish(),
      backgroundAi: () => models.status(),
      onEmbeddingProgress: (embedding) => progress.set({ embedding }),
    });
    mapService = service;
    agent.onIdle(() => service.onAgentIdle());
    function publish(): MapSnapshot {
      version += 1;
      const view = service.view();
      const c4 = buildC4(root, files, edges, view.components, unresolved, names.lookup);
      names.request(c4.pending);
      c4.model.warnings.push(...classifyWarnings(names.status(), models.status()));
      snapshot = { ...buildSnapshot(version, projectName, files, edges, view), c4: c4.model, overview: overview.build(view.components, files, edges, view.status.layer === 'ai' && view.status.grouping !== 'running') };
      running.broadcast({ type: 'map.snapshot', snapshot });
      boardControl.recheckPlans();
      return snapshot;
    }
    index.onChange(() => {
      files = index.files();
      edges = computeFileEdges(files, adapters);
      unresolved = unresolvedImports(files, adapters);
      service.update(files, edges);
      if (snapshot) publish();
    });
    deployWatch = watchDeploy(root, () => {
      if (snapshot) publish();
    });
    await service.start(files, edges);
    if (!closing) {
      const initial = publish();
      console.log(`  ${initial.files.length} files, ${initial.components.length} components (${initial.status.layer} map)`);
    }
  }
} catch (error) {
  lock.release();
  console.error(`CodeRay core failed to start: ${(error as Error).message}`);
  process.exit(1);
}
