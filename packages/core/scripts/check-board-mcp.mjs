// Early risk check: do the real claude, codex and opencode CLIs of board cards connect to the core's coderay MCP server?
// Every CLI runs under scratch homes (HOME, CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_*) that share the owner's config as the core's
// account homes do; nothing is written outside the scratch directory, no key is typed and no model is called.
// Run: node packages/core/scripts/check-board-mcp.mjs [--scratch <dir>] [--codex-auth <auth.json>]
// codex shows its sign-in before it starts MCP servers: sign in once by hand under a scratch home
// (CODEX_HOME=<scratch dir> codex login) and pass that home's auth.json; the run uses a copy of it.
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';

const PORT = 4399;
const WAIT_MS = 20_000;
const STOP_MS = 30_000;
const ENGINES = ['claude', 'codex', 'opencode'];
// The entries linkSharedConfig shares with an account home.
const CLAUDE_ENTRIES = ['settings.json', 'CLAUDE.md', 'skills', 'plugins', 'agents', 'commands', 'output-styles', 'hooks', 'keybindings.json'];
const CODEX_ENTRIES = ['config.toml', 'AGENTS.md', 'prompts', 'skills'];
const KEPT_ENV = ['PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR'];

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const owner = homedir();
const option = (name) => {
  const index = process.argv.indexOf(name);
  return index > 0 && process.argv[index + 1] !== undefined ? resolve(process.argv[index + 1]) : null;
};
const base = option('--scratch') ?? tmpdir();
const codexAuth = option('--codex-auth');
mkdirSync(base, { recursive: true });
const dir = realpathSync(mkdtempSync(join(base, 'check-board-mcp-')));
const at = (...parts) => join(dir, ...parts);
const project = at('project');
const homes = { home: at('home'), ide: at('ide-home'), claude: at('claude'), codex: at('codex'), xdg: at('xdg') };
for (const path of [project, ...Object.values(homes)]) mkdirSync(path, { recursive: true });

// Files are copied, so that a CLI writing its settings never reaches the owner's; directories are linked, as for an account.
function share(source, target) {
  const stat = statSync(source, { throwIfNoEntry: false });
  if (stat === undefined || lstatSync(target, { throwIfNoEntry: false }) !== undefined) return;
  mkdirSync(dirname(target), { recursive: true });
  if (stat.isDirectory()) symlinkSync(source, target);
  else copyFileSync(source, target);
}

// claude writes its plugins' state at startup: the plugins themselves are linked, their state files and store copied.
function sharePlugins(source, target) {
  if (statSync(source, { throwIfNoEntry: false })?.isDirectory() !== true) return;
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) {
    if (name === 'store') cpSync(join(source, name), join(target, name), { recursive: true });
    else share(join(source, name), join(target, name));
  }
}

for (const name of CLAUDE_ENTRIES) {
  if (name === 'plugins') sharePlugins(join(owner, '.claude', name), join(homes.claude, name));
  else share(join(owner, '.claude', name), join(homes.claude, name));
}
writeFileSync(join(homes.claude, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { [project]: { hasTrustDialogAccepted: true } } }));

for (const name of CODEX_ENTRIES) share(join(owner, '.codex', name), join(homes.codex, name));
const codexConfig = join(homes.codex, 'config.toml');
const ownerToml = existsSync(codexConfig) ? readFileSync(codexConfig, 'utf8') : '';
// Top-level keys go before the first table: no update prompt, no system keychain shared with the owner's codex.
const topKeys = ['check_for_update_on_startup = false', 'cli_auth_credentials_store = "file"']
  .filter((line) => !new RegExp(`^${line.split(' ')[0]}\\s*=`, 'm').test(ownerToml));
writeFileSync(codexConfig, `${topKeys.join('\n')}\n${ownerToml}\n[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`);
if (codexAuth !== null) {
  copyFileSync(codexAuth, join(homes.codex, 'auth.json'));
  chmodSync(join(homes.codex, 'auth.json'), 0o600);
}

const xdg = { XDG_CONFIG_HOME: join(homes.xdg, 'config'), XDG_DATA_HOME: join(homes.xdg, 'data'), XDG_STATE_HOME: join(homes.xdg, 'state'), XDG_CACHE_HOME: join(homes.xdg, 'cache') };
for (const path of Object.values(xdg)) mkdirSync(path, { recursive: true });
share(join(owner, '.config', 'opencode'), join(xdg.XDG_CONFIG_HOME, 'opencode'));

const token = randomBytes(24).toString('base64url');
const env = {
  ...Object.fromEntries(KEPT_ENV.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))),
  TERM: 'xterm-256color', HOME: homes.home, CLAUDE_CONFIG_DIR: homes.claude, CODEX_HOME: homes.codex, ...xdg,
  IDE_CORE_TOKEN: token, DISABLE_AUTOUPDATER: '1',
};

const core = spawn(process.execPath, ['--import', 'tsx', 'packages/core/src/main.ts', '--project', project, '--port', String(PORT), '--ide-home', homes.ide], {
  cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'],
});
const coreLog = [];
const logged = new Map();
let coreExit = null;
const coreExited = new Promise((resolveExit) => core.once('exit', (code, signal) => {
  coreExit = signal ?? code;
  resolveExit();
}));
const lines = (stream, onLine) => {
  let rest = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop();
    for (const line of parts) onLine(line);
  });
};
lines(core.stdout, (line) => {
  coreLog.push(line);
  const match = /^board-mcp: ([0-9a-f]{16}) (initialize|tools\/list)$/.exec(line);
  if (match) logged.set(match[1], new Set([...(logged.get(match[1]) ?? []), match[2]]));
});
lines(core.stderr, (line) => coreLog.push(line));

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
async function until(check, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(100);
  }
  return check();
}

// What xterm answers by itself: a TUI waits for these before it draws.
const TERMINAL_QUERIES = [
  [/\x1b\[6n/g, '\x1b[1;1R'],
  [/\x1b\[0?c/g, '\x1b[?62;22c'],
  [/\x1b\[>0?c/g, '\x1b[>0;10;1c'],
  [/\x1b\]10;\?(?:\x07|\x1b\\)/g, '\x1b]10;rgb:ffff/ffff/ffff\x1b\\'],
  [/\x1b\]11;\?(?:\x07|\x1b\\)/g, '\x1b]11;rgb:0000/0000/0000\x1b\\'],
];
// A TUI places its words with cursor moves: a move to another row starts a line, one along the row is a space.
const strip = (text) => {
  let row = null;
  return text
    .replace(/\x1b\[(\d*)(?:;\d*)?[Hf]/g, (_, at) => {
      const moved = at !== row;
      row = at;
      return moved ? '\n' : ' ';
    })
    .replace(/\x1b\[\d*[CG]/g, ' ')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1bP[^\x1b]*\x1b\\/g, '')
    .replace(/\x1b\[[0-9;?<>=!]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][0-9A-Za-z]|\x1b[=>78DEM]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
};
const screenLines = (text) => strip(text).split(/\r?\n|\r/).map((line) => line.replace(/\s+/g, ' ').trim()).filter((line) => line !== '');

const outcomes = [];
let socket;
try {
  if (!(await until(() => coreExit !== null || coreLog.some((line) => line.startsWith('CodeRay core: /')), 60_000)) || coreExit !== null) {
    throw new Error(`the core did not start (exit ${coreExit}):\n${coreLog.slice(-15).join('\n')}`);
  }
  socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${token}`);
  const screens = new Map();
  const started = new Map();
  let board = null;
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (message.type === 'board.snapshot') board = message.board;
    else if (message.type === 'board.session.started' || message.type === 'board.error') started.set(message.requestId, message);
    else if (message.type === 'terminal.output') {
      screens.set(message.id, `${screens.get(message.id) ?? ''}${message.data}`.slice(-20_000));
      for (const [query, answer] of TERMINAL_QUERIES) {
        for (const _ of message.data.matchAll(query)) socket.send(JSON.stringify({ type: 'terminal.input', id: message.id, data: answer }));
      }
    }
  });
  await new Promise((resolveOpen, rejectOpen) => {
    socket.addEventListener('open', resolveOpen, { once: true });
    socket.addEventListener('error', () => rejectOpen(new Error('could not open the core socket')), { once: true });
  });
  await until(() => board !== null, 10_000);
  const columnId = board?.columns[0]?.id;
  if (columnId === undefined) throw new Error('the core sent no board');

  const cards = new Map();
  for (const engine of ENGINES) {
    const requestId = randomUUID();
    socket.send(JSON.stringify({ type: 'board.session.new', requestId, columnId, engine, accountId: null, model: null, cols: 120, rows: 40 }));
    await until(() => started.has(requestId), 10_000);
    const reply = started.get(requestId);
    if (reply?.type === 'board.session.started') cards.set(engine, reply.cardId);
    else outcomes.push([engine, false, `not started: ${reply?.message ?? 'no answer'}`, []]);
  }
  const both = (cardId) => logged.get(cardId)?.size === 2;
  await until(() => [...cards.values()].every(both), WAIT_MS);
  for (const [engine, cardId] of cards) {
    const screen = screenLines(screens.get(cardId) ?? '');
    const seen = [...(logged.get(cardId) ?? [])];
    if (both(cardId)) outcomes.push([engine, true, 'initialize + tools/list', []]);
    else outcomes.push([engine, false, `no connection in ${WAIT_MS / 1000} s${seen.length > 0 ? ` (only ${seen.join(', ')})` : ''} (screen: ${screen.at(-1) ?? 'empty'})`, screen.slice(-8)]);
    socket.send(JSON.stringify({ type: 'board.session.stop', cardId }));
  }
  await until(() => [...cards.values()].every((cardId) => board?.cards[cardId]?.status === 'stopped'), 10_000);
} catch (error) {
  outcomes.push(['check', false, error instanceof Error ? error.message : String(error), []]);
} finally {
  socket?.close();
  if (coreExit === null) {
    core.kill('SIGTERM');
    if (!(await until(() => coreExit !== null, STOP_MS))) core.kill('SIGKILL');
    await coreExited;
  }
  rmSync(dir, { recursive: true, force: true });
}

for (const [engine, , text, screen] of outcomes) {
  console.log(`${engine}: ${text}`);
  for (const line of screen) console.log(`    | ${line.slice(0, 160)}`);
}
const warnings = coreLog.filter((line) => line.startsWith('board-mcp:') && !/ (initialize|tools\/list)$/.test(line));
for (const line of warnings) console.log(`core: ${line}`);
process.exit(outcomes.length === ENGINES.length && outcomes.every(([, ok]) => ok) ? 0 : 1);
