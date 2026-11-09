// The interactive claude of CodeRay's agent terminal: no -p, a TTY. It runs the hooks of --settings the way claude does and prints what it does.
//   FAKE_CLAUDE_TUI_TOOL    {"name","input"}: every turn runs this tool between the prompt and the answer.
//   FAKE_CLAUDE_TUI_SLOW_MS every turn waits this long for Esc before it answers; Esc interrupts it.
//   FAKE_CLAUDE_TUI_HOOK_SESSION the session id the turn hooks report, as another claude's would.
//   FAKE_CLAUDE_NO_MCP=1    never connects to coderay, as a claude whose MCP is blocked by a managed setting
//   FAKE_CLAUDE_TUI_USAGE   N: each answer is written with a model and usage of N tokens times the answers this session has given so far
// With --mcp-config it connects to the coderay server at start, as claude does. Typed commands:
//   /plan <json>    calls propose_plan with the JSON      /review <json>  calls show_review with the JSON
//   /ask            runs Bash behind a permission question: PreToolUse, then "Allow Bash? (y/n)" (Notification hook, permission_prompt)
//   /clear          moves to a new session id with a new, empty transcript: SessionStart with source "clear" under the new id, no UserPromptSubmit, no Stop;
//                   every later hook and transcript line is the new session's. It prints "cleared: session <id>" after the hook has run.
// A tool named mcp__<server>__<tool> asks the same question unless the --settings file allows mcp__<server> (or the tool) in permissions.allow.
// Only y, n or a bare Enter (= yes) answer a question, every other key is ignored. A yes runs the tool (PostToolUse) and the turn ends with Stop;
// a no ends the turn at once with "Interrupted" and no Stop, as claude does.
// The answer is printed after the Stop hook: a test that sees it on screen knows CodeRay has seen the turn end. "/exit" quits.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const argv = process.argv.slice(2);
const flag = (name) => {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
};
let sessionId = flag('--resume') ?? flag('--session-id') ?? 'fake-session';
const settings = flag('--settings') ? JSON.parse(readFileSync(flag('--settings'), 'utf8')) : null;
const mcpConfig = flag('--mcp-config') ? JSON.parse(readFileSync(flag('--mcp-config'), 'utf8')) : null;
const tool = process.env.FAKE_CLAUDE_TUI_TOOL ? JSON.parse(process.env.FAKE_CLAUDE_TUI_TOOL) : null;
const slowMs = Number(process.env.FAKE_CLAUDE_TUI_SLOW_MS ?? 0);
const usage = Number(process.env.FAKE_CLAUDE_TUI_USAGE ?? 0);
const transcriptOf = (id) => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects', realpathSync(process.cwd()).replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`);
let transcript = transcriptOf(sessionId);
let answers = 0;

const say = (text) => process.stdout.write(`${text.replace(/\r?\n/g, '\r\n')}\r\n`);
const record = (entry) => {
  if (process.env.FAKE_CLAUDE_RECORD) appendFileSync(process.env.FAKE_CLAUDE_RECORD, `${JSON.stringify(entry)}\n`);
};
const append = (entry) => {
  mkdirSync(dirname(transcript), { recursive: true });
  appendFileSync(transcript, `${JSON.stringify(entry)}\n`);
};

function runHook(hook, payload) {
  return new Promise((resolve) => {
    const child = spawn(hook.command, hook.args ?? [], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      if (code === 2) return resolve({ allowed: false, reason: stderr.trim() });
      let output = null;
      try {
        output = code === 0 ? JSON.parse(stdout).hookSpecificOutput : null;
      } catch {
        output = null;
      }
      resolve(output?.permissionDecision === 'deny' ? { allowed: false, reason: output.permissionDecisionReason ?? '' } : { allowed: true, reason: '' });
    });
    child.stdin.end(payload);
  });
}

async function fire(event, fields = {}, target) {
  const reported = event === 'SessionStart' ? sessionId : (process.env.FAKE_CLAUDE_TUI_HOOK_SESSION ?? sessionId);
  const payload = JSON.stringify({ session_id: reported, transcript_path: transcript, cwd: process.cwd(), permission_mode: 'default', hook_event_name: event, ...fields });
  const matches = (entry) => target === undefined || !entry.matcher || entry.matcher === '*' || new RegExp(`^(?:${entry.matcher})$`).test(target);
  let verdict = { allowed: true, reason: '' };
  for (const entry of (settings?.hooks?.[event] ?? []).filter(matches)) {
    for (const hook of entry.hooks ?? []) {
      const result = await runHook(hook, payload);
      if (!result.allowed) verdict = result;
    }
  }
  return verdict;
}

const connectCoderay = async () => {
  const server = mcpConfig?.mcpServers?.coderay;
  if (!server || process.env.FAKE_CLAUDE_NO_MCP === '1') return null;
  try {
    const client = new Client({ name: 'fake-claude', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers ?? {} } }));
    await client.listTools();
    return client;
  } catch (error) {
    say(`✗ MCP server coderay failed to connect: ${error.message}`);
    return null;
  }
};
const coderay = connectCoderay();

async function callCoderay(name, input) {
  const client = await coderay;
  if (client === null) return { text: 'MCP server coderay is not connected', isError: true };
  try {
    const result = await client.callTool({ name, arguments: input });
    return { text: (result.content ?? []).map((part) => part.text ?? '').join('\n'), isError: result.isError === true };
  } catch (error) {
    return { text: String(error?.message ?? error), isError: true };
  }
}

let toolCalls = 0;
const allowedBySettings = (name) => (settings?.permissions?.allow ?? []).some((rule) => name === rule || name.startsWith(`${rule}__`));
const interrupt = () => {
  append({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
  say('Interrupted · What should Claude do instead?');
};

async function useTool({ name, input = {} }, call = async () => ({ text: 'ok', isError: false }), ask = false) {
  const id = `toolu_fake_tui_${(toolCalls += 1)}`;
  append({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  const verdict = await fire('PreToolUse', { tool_name: name, tool_input: input, tool_use_id: id }, name);
  record({ hook: { id, tool: name, ...verdict } });
  if (!verdict.allowed) {
    say(`✗ ${name} denied: ${verdict.reason}`);
    append({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: verdict.reason }] } });
    return { text: verdict.reason, isError: true };
  }
  if ((ask || (name.startsWith('mcp__') && !allowedBySettings(name))) && !(await askPermission(name))) {
    append({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'The user rejected this tool use' }] } });
    interrupt();
    return { text: 'The user rejected this tool use', isError: true, interrupted: true };
  }
  const result = await call();
  say(`${result.isError ? '✗' : '✓'} ${name} ${result.isError ? 'failed' : 'done'}`);
  await fire('PostToolUse', { tool_name: name, tool_input: input, tool_response: result.text, tool_use_id: id }, name);
  append({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result.text, ...(result.isError ? { is_error: true } : {}) }] } });
  return result;
}

let question = null;
async function askPermission(name) {
  const answered = new Promise((resolve) => {
    question = (answer) => {
      question = null;
      resolve(answer);
    };
  });
  say(`Allow ${name}? (y/n)`);
  await fire('Notification', { message: `Claude needs your permission to use ${name}`, notification_type: 'permission_prompt' }, 'permission_prompt');
  return (await answered) === 'y';
}

const MCP_COMMANDS = { plan: 'propose_plan', review: 'show_review' };
async function runCommand(prompt) {
  if (prompt === '/ask') return useTool({ name: 'Bash', input: { command: 'ls' } }, async () => ({ text: 'Bash ran ls', isError: false }), true);
  const match = /^\/(plan|review)\s+([\s\S]+)$/.exec(prompt);
  if (match === null) return null;
  const toolName = MCP_COMMANDS[match[1]];
  let input;
  try {
    input = JSON.parse(match[2]);
  } catch (error) {
    return { text: `/${match[1]} takes a JSON argument: ${error.message}`, isError: true };
  }
  return useTool({ name: `mcp__coderay__${toolName}`, input }, () => callCoderay(toolName, input));
}

let escape = null;
const waitForEscape = (ms) => new Promise((resolve) => {
  const timer = setTimeout(() => {
    escape = null;
    resolve(false);
  }, ms);
  escape = () => {
    clearTimeout(timer);
    escape = null;
    resolve(true);
  };
});

async function turn(prompt) {
  append({ type: 'user', message: { role: 'user', content: prompt } });
  await fire('UserPromptSubmit', { prompt });
  say('● working');
  if (tool && (await useTool(tool)).interrupted) return;
  if (slowMs > 0) {
    const interrupted = waitForEscape(slowMs);
    say('● thinking slowly, Esc interrupts');
    if (await interrupted) {
      interrupt();
      return;
    }
  }
  const command = await runCommand(prompt);
  if (command?.interrupted) return;
  const { text: answer, isError } = command ?? { text: `fake answer to: ${prompt}`, isError: false };
  answers += 1;
  const used = usage > 0 ? { model: 'claude-opus-5-5', usage: { input_tokens: usage * answers, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } : {};
  append({ type: 'assistant', message: { role: 'assistant', ...used, content: [{ type: 'text', text: answer }] } });
  await fire('Stop', { last_assistant_message: answer, stop_hook_active: false });
  say(`${isError ? '✗' : '●'} ${answer}`);
}

async function clear() {
  sessionId = randomUUID();
  transcript = transcriptOf(sessionId);
  answers = 0;
  record({ cleared: sessionId });
  await fire('SessionStart', { source: 'clear' });
  say(`cleared: session ${sessionId}`);
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
let line = '';
let busy = false;
let pasting = false;
// The head of a paste marker that a chunk ended in the middle of: kept until the next chunk says which marker it was.
let held = '';
const ask = () => process.stdout.write('> ');

function submit() {
  const prompt = line;
  line = '';
  say('');
  if (prompt === '/exit') {
    say('bye');
    process.stdout.write('', () => process.exit(0));
    return;
  }
  if (prompt === '') return ask();
  busy = true;
  if (prompt === '/clear') {
    void clear().finally(() => {
      busy = false;
      ask();
    });
    return;
  }
  void turn(prompt).finally(() => {
    busy = false;
    ask();
  });
}

function insert(text) {
  line += text;
  process.stdout.write(text.replace(/\r?\n/g, '\r\n'));
}

// How much of the end of `text` could be the start of `marker`.
function partial(text, marker) {
  for (let size = Math.min(text.length, marker.length - 1); size > 0; size -= 1) if (marker.startsWith(text.slice(-size))) return size;
  return 0;
}

function press(char) {
  if (question !== null) {
    const answer = /[yY\r\n]/.test(char) ? 'y' : /[nN]/.test(char) ? 'n' : null;
    if (answer === null) return;
    say(answer);
    question(answer);
    return;
  }
  if (busy) return;
  if (char === '\r' || char === '\n') submit();
  else if (char === '\x7f') {
    line = line.slice(0, -1);
    process.stdout.write('\b \b');
  } else if (char >= ' ') insert(char);
}

// The owner's message from the board arrives as a bracketed paste; its newlines stay in the message.
function onInput(chunk) {
  if (chunk === '\x1b' && held === '' && !pasting) return escape?.();
  let text = held + chunk;
  held = '';
  while (text !== '') {
    if (pasting) {
      const end = text.indexOf(PASTE_END);
      const kept = end === -1 ? partial(text, PASTE_END) : 0;
      const body = end === -1 ? text.slice(0, text.length - kept) : text.slice(0, end);
      if (!busy && question === null) insert(body);
      if (end === -1) {
        held = text.slice(text.length - kept);
        return;
      }
      pasting = false;
      text = text.slice(end + PASTE_END.length);
    } else if (text.startsWith(PASTE_START)) {
      pasting = true;
      text = text.slice(PASTE_START.length);
    } else if (PASTE_START.startsWith(text)) {
      held = text;
      return;
    } else if (text[0] === '\x1b') {
      return;
    } else {
      press(text[0]);
      text = text.slice(1);
    }
  }
}

record({ argv, pid: process.pid, claudecode: process.env.CLAUDECODE ?? null, configDir: process.env.CLAUDE_CONFIG_DIR ?? null, interactive: true });
if (process.env.FAKE_CLAUDE_HOOKS !== 'off') await fire('SessionStart', { source: flag('--resume') ? 'resume' : 'startup' });
say('FAKE CLAUDE INTERACTIVE');
say(flag('--resume') ? 'resumed the conversation' : 'a new conversation');
ask();
process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', onInput);
process.stdin.on('close', () => process.exit(0));
await new Promise(() => {});
