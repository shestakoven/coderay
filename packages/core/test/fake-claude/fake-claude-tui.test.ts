import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { boardMcpRoute, type CardTools } from '../../src/board/board-mcp';
import { startServer } from '../../src/server/server';
import { tempDir, waitFor } from '../helpers';

const FAKE_CLAUDE_TUI = fileURLToPath(new URL('./fake-claude-tui.mjs', import.meta.url));
const CARD = '0123456789abcdef';
const TOKEN = 'card-token';
const WAIT_MS = 8_000;

const PLAN = {
  title: 'Fix login',
  summary: 'Rework the session check.',
  parts: [
    { path: 'src/auth.ts', role: 'Changes the check', kind: 'change' },
    { path: 'src/session.ts', role: 'Read by the check', kind: 'read' },
  ],
  links: [{ from: 'src/auth.ts', to: 'src/session.ts' }],
};
const PROPOSE_ANSWER = 'stub: the plan is on the owner screen';

// The core's /board-mcp route as the board mounts it, with a card whose tools are recorded.
async function boardMcp() {
  const proposed: unknown[] = [];
  const connected: string[] = [];
  const tools: CardTools = {
    propose: async (raw) => {
      proposed.push(raw);
      return PROPOSE_ANSWER;
    },
    review: async () => 'unused',
    setTitle: () => true,
  };
  const route = boardMcpRoute({ cardOf: (token) => (token === TOKEN ? CARD : null), toolsFor: (cardId) => (cardId === CARD ? tools : null), onConnected: (cardId) => connected.push(cardId) });
  const server = await startServer({ port: 0, token: 'ui-token', snapshot: () => null, routes: [route] });
  onTestFinished(async () => {
    await route.close();
    await server.close();
  });
  const configPath = join(tempDir('fake-tui-mcp-'), 'board.mcp.json');
  const coderay = { type: 'http', url: `http://127.0.0.1:${server.port}/board-mcp`, headers: { Authorization: `Bearer ${TOKEN}` } };
  writeFileSync(configPath, JSON.stringify({ mcpServers: { coderay } }));
  return { proposed, connected, configPath };
}

// The interactive fake on pipes: what the user types goes to its stdin, what it prints is the screen.
function startFake(args: string[]) {
  const child = spawn(process.execPath, [FAKE_CLAUDE_TUI, ...args], {
    cwd: tempDir('fake-tui-cwd-'),
    env: { ...process.env, CLAUDE_CONFIG_DIR: tempDir('fake-tui-config-') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let screen = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (screen += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  child.stdin.on('error', () => {});
  onTestFinished(() => {
    child.kill();
  });
  return {
    screen: () => screen,
    type: (text: string) => child.stdin.write(text),
    until: async (label: string, probe: () => unknown): Promise<void> => {
      try {
        await waitFor(probe, label, WAIT_MS);
      } catch (error) {
        throw new Error(`${(error as Error).message}\nscreen: ${JSON.stringify(screen)}\nstderr: ${stderr}`);
      }
    },
  };
}

const RECORD_HOOK = `import { appendFileSync } from 'node:fs';
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
appendFileSync(process.argv[2], input + '\\n');
`;

// A settings file whose hooks of the turn append the payload they were given to a file.
function recordingHooks(allow?: string[]) {
  const dir = tempDir('fake-tui-hooks-');
  const events = join(dir, 'events.jsonl');
  const script = join(dir, 'record-hook.mjs');
  writeFileSync(script, RECORD_HOOK);
  const group = { hooks: [{ type: 'command', command: process.execPath, args: [script, events] }] };
  const settingsPath = join(dir, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({ hooks: { UserPromptSubmit: [group], PreToolUse: [group], PostToolUse: [group], Notification: [{ matcher: 'permission_prompt', ...group }], Stop: [group] }, ...(allow ? { permissions: { allow } } : {}) }));
  const payloads = (): Record<string, unknown>[] => (existsSync(events) ? readFileSync(events, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : []);
  return { settingsPath, payloads, names: () => payloads().map((payload) => payload.hook_event_name) };
}

// One /ask turn: what had run while the question was open, and what had run once `answer` was typed.
async function answerQuestion(answer: string) {
  const hooks = recordingHooks();
  const fake = startFake(['--session-id', 'tui-session', '--settings', hooks.settingsPath]);
  await fake.until('the fake is ready', () => fake.screen().includes('FAKE CLAUDE INTERACTIVE'));
  fake.type('/ask\r');
  await fake.until('the question on the screen', () => fake.screen().includes('Allow Bash? (y/n)'));
  await fake.until('the Notification hook has run', () => hooks.names().includes('Notification'));
  const whileAsking = hooks.names();
  const notification = hooks.payloads()[2];

  fake.type(answer);
  await fake.until('the turn has ended', () => fake.screen().slice(fake.screen().indexOf('Allow Bash? (y/n)')).endsWith('> '));
  const stop = hooks.payloads().find((payload) => payload.hook_event_name === 'Stop');
  return { whileAsking, notification, finished: hooks.names(), stopMessage: stop?.last_assistant_message, screen: fake.screen() };
}

describe('the interactive fake claude', () => {
  it('connects to the mcp config and proposes a plan', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    const board = await boardMcp();
    const fake = startFake(['--session-id', 'tui-session', '--mcp-config', board.configPath, '--settings', recordingHooks(['mcp__coderay']).settingsPath]);

    await fake.until('the fake has initialized and listed the tools', () => board.connected.length > 0 && info.mock.calls.some((call) => call[0] === `board-mcp: ${CARD} tools/list`));
    expect(board.connected).toEqual([CARD]);

    fake.type(`/plan ${JSON.stringify(PLAN)}\r`);
    await fake.until('the answer to the plan on the screen', () => fake.screen().includes(PROPOSE_ANSWER));

    expect(board.proposed).toEqual([PLAN]);
  });

  it('a permission question fires the notification hook', async () => {
    const allowed = await answerQuestion('y');
    const denied = await answerQuestion('n');

    expect(allowed.whileAsking).toEqual(['UserPromptSubmit', 'PreToolUse', 'Notification']);
    expect(allowed.notification).toMatchObject({ hook_event_name: 'Notification', notification_type: 'permission_prompt', session_id: 'tui-session' });
    // A yes runs the tool and ends the turn; a no interrupts it, as claude does, with no PostToolUse and no Stop.
    expect(allowed.finished).toEqual(['UserPromptSubmit', 'PreToolUse', 'Notification', 'PostToolUse', 'Stop']);
    expect(allowed.stopMessage).toBe('Bash ran ls');
    expect(denied.finished).toEqual(['UserPromptSubmit', 'PreToolUse', 'Notification']);
    expect(denied.screen).toContain('Interrupted · What should Claude do instead?');
  });

  it('only y, n or a bare Enter answer a question', async () => {
    const hooks = recordingHooks();
    const fake = startFake(['--session-id', 'tui-session', '--settings', hooks.settingsPath]);
    await fake.until('the fake is ready', () => fake.screen().includes('FAKE CLAUDE INTERACTIVE'));
    fake.type('/ask\r');
    await fake.until('the question on the screen', () => fake.screen().includes('Allow Bash? (y/n)'));

    fake.type('maybe\x1b[A');
    fake.type('\r');
    await fake.until('the turn has ended', () => hooks.names().includes('Stop'));

    // Other keys changed nothing and were not echoed; the bare Enter was a yes.
    expect(hooks.names()).toEqual(['UserPromptSubmit', 'PreToolUse', 'Notification', 'PostToolUse', 'Stop']);
    expect(fake.screen().slice(fake.screen().indexOf('Allow Bash? (y/n)'))).not.toContain('maybe');
  });

  it('an mcp tool the settings do not allow asks first, an allowed one does not', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    const board = await boardMcp();
    const asking = recordingHooks();
    const fake = startFake(['--session-id', 'tui-session', '--mcp-config', board.configPath, '--settings', asking.settingsPath]);
    await fake.until('the fake is connected', () => board.connected.length > 0);

    fake.type(`/plan ${JSON.stringify(PLAN)}\r`);
    await fake.until('the question on the screen', () => fake.screen().includes('Allow mcp__coderay__propose_plan? (y/n)'));
    expect(board.proposed).toEqual([]);
    fake.type('y');
    await fake.until('the plan proposed', () => board.proposed.length === 1);

    const allowing = recordingHooks(['mcp__coderay']);
    const quiet = startFake(['--session-id', 'tui-session', '--mcp-config', board.configPath, '--settings', allowing.settingsPath]);
    await quiet.until('the fake is connected', () => board.connected.length > 1);
    quiet.type(`/plan ${JSON.stringify(PLAN)}\r`);
    await quiet.until('the plan proposed without a question', () => board.proposed.length === 2);
    expect(quiet.screen()).not.toContain('Allow mcp__coderay');
  });

  it('/clear moves to a new session id: SessionStart with source clear, then every hook and transcript line is the new session\'s', async () => {
    const dir = tempDir('fake-tui-clear-');
    const events = join(dir, 'events.jsonl');
    const script = join(dir, 'record-hook.mjs');
    writeFileSync(script, RECORD_HOOK);
    const group = { hooks: [{ type: 'command', command: process.execPath, args: [script, events] }] };
    const settingsPath = join(dir, 'settings.json');
    writeFileSync(settingsPath, JSON.stringify({ hooks: { SessionStart: [group], UserPromptSubmit: [group], Stop: [group] } }));
    const payloads = (): Record<string, unknown>[] => (existsSync(events) ? readFileSync(events, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : []);
    const fake = startFake(['--session-id', 'tui-session', '--settings', settingsPath]);
    await fake.until('the fake is ready', () => fake.screen().includes('FAKE CLAUDE INTERACTIVE'));

    fake.type('/clear\r');
    await fake.until('the clear on the screen', () => /cleared: session \S+/.test(fake.screen()));
    const cleared = /cleared: session (\S+)/.exec(fake.screen())![1]!;
    fake.type('hi\r');
    await fake.until('the answer on the screen', () => fake.screen().includes('fake answer to: hi'));

    expect(cleared).not.toBe('tui-session');
    expect(payloads().map((payload) => [payload.hook_event_name, payload.session_id, payload.source])).toEqual([
      ['SessionStart', 'tui-session', 'startup'], ['SessionStart', cleared, 'clear'], ['UserPromptSubmit', cleared, undefined], ['Stop', cleared, undefined],
    ]);
  });

  it('accepts a bracketed paste and echoes it as the typed message', async () => {
    const hooks = recordingHooks();
    const fake = startFake(['--session-id', 'tui-session', '--settings', hooks.settingsPath]);
    await fake.until('the fake is ready', () => fake.screen().includes('FAKE CLAUDE INTERACTIVE'));
    const message = 'rename the helper\nand fix its callers';

    fake.type('\x1b[200~rename the ');
    await fake.until('the first part of the paste on the screen', () => fake.screen().includes('> rename the '));
    fake.type('helper\nand fix its callers\x1b[201~');
    await fake.until('the whole paste on the screen', () => fake.screen().includes('> rename the helper\r\nand fix its callers'));
    fake.type('\r');
    await fake.until('the turn has ended', () => hooks.names().includes('Stop'));

    expect(hooks.payloads()[0]).toMatchObject({ hook_event_name: 'UserPromptSubmit', prompt: message });
    expect(hooks.payloads().find((payload) => payload.hook_event_name === 'Stop')).toMatchObject({ last_assistant_message: `fake answer to: ${message}` });
  });

  it('holds a paste marker split across chunks until the next chunk completes it', async () => {
    const hooks = recordingHooks();
    const fake = startFake(['--session-id', 'tui-session', '--settings', hooks.settingsPath]);
    await fake.until('the fake is ready', () => fake.screen().includes('FAKE CLAUDE INTERACTIVE'));

    fake.type('\x1b[20');
    fake.type('0~one\ntwo\x1b[2');
    await fake.until('the pasted text up to the held marker', () => fake.screen().includes('> one\r\ntwo'));
    fake.type('01~\r');
    await fake.until('the turn has ended', () => hooks.names().includes('Stop'));

    // Neither marker leaked into the message, and the paste mode ended with its marker.
    expect(hooks.payloads()[0]).toMatchObject({ hook_event_name: 'UserPromptSubmit', prompt: 'one\ntwo' });
  });
});
