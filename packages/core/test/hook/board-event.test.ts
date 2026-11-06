import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { tempDir } from '../helpers';

const BOARD_EVENT_SCRIPT = fileURLToPath(new URL('../../src/hook/board-event.mjs', import.meta.url));
const BOARD_NOTIFY_SCRIPT = fileURLToPath(new URL('../../src/hook/board-notify.mjs', import.meta.url));
const CARD = '0123456789abcdef';

interface Seen {
  method?: string;
  url?: string;
  authorization?: string;
  body: string;
}

function run(script: string, args: string[], input = ''): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
    onTestFinished(() => {
      child.kill();
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function config(url: string): string {
  const path = join(tempDir('ide-board-hook-'), 'card.json');
  writeFileSync(path, JSON.stringify({ url, secret: 's3cret', cardId: CARD }));
  return path;
}

// The core's /board-event endpoint: keeps what it was sent and answers 204, or as told, or not at all.
async function core(answer: { status: number; text: string } | 'hang' = { status: 204, text: '' }) {
  const requests: Seen[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', (chunk: string) => (body += chunk));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
      if (answer !== 'hang') res.writeHead(answer.status).end(answer.text);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/board-event`, requests };
}

const posted = (requests: Seen[]): unknown[] => requests.map((request) => JSON.parse(request.body));

const NOTIFICATION = { hook_event_name: 'Notification', session_id: 'claude-1', cwd: '/work/tree', message: 'Claude needs your permission to use Bash' };

describe('board-event hook script', () => {
  it('posts a permission prompt as needs-you', async () => {
    const { url, requests } = await core();
    const input = JSON.stringify({ ...NOTIFICATION, notification_type: 'permission_prompt' });
    expect(await run(BOARD_EVENT_SCRIPT, [config(url)], input)).toEqual({ code: 0, stdout: '' });
    expect(requests.map((r) => [r.method, r.url, r.authorization])).toEqual([['POST', '/board-event', 'Bearer s3cret']]);
    expect(posted(requests)).toMatchObject([{ cardId: CARD, signal: 'permission' }]);
  });

  it('ignores an idle notification', async () => {
    const { url, requests } = await core();
    const input = JSON.stringify({ ...NOTIFICATION, notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
    expect(await run(BOARD_EVENT_SCRIPT, [config(url)], input)).toEqual({ code: 0, stdout: '' });
    expect(requests).toEqual([]);
  });

  it('exits 0 with no output when the core is down', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const path = config(`http://127.0.0.1:${port}/board-event`);
    const permission = JSON.stringify({ ...NOTIFICATION, notification_type: 'permission_prompt' });
    expect(await run(BOARD_EVENT_SCRIPT, [path], permission)).toEqual({ code: 0, stdout: '' });
    expect(await run(BOARD_EVENT_SCRIPT, [path], 'not json')).toEqual({ code: 0, stdout: '' });
  });

  it('prints nothing on any other path either', async () => {
    const PROMPT = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'claude-1', cwd: '/work/tree', prompt: 'fix the login' });
    const bad = join(tempDir('ide-board-hook-'), 'bad.json');
    writeFileSync(bad, 'not json');
    const missing = join(tempDir('ide-board-hook-'), 'missing.json');
    const answered = [200, 400, 500];
    const outputs: { code: number | null; stdout: string }[] = [];
    for (const status of answered) outputs.push(await run(BOARD_EVENT_SCRIPT, [config((await core({ status, text: '{"decision":"block"}' })).url)], PROMPT));
    outputs.push(await run(BOARD_EVENT_SCRIPT, [bad], PROMPT), await run(BOARD_EVENT_SCRIPT, [missing], PROMPT));
    const { url, requests } = await core();
    for (const input of ['', 'not json', JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'claude-1' })]) outputs.push(await run(BOARD_EVENT_SCRIPT, [config(url)], input));
    expect(outputs).toEqual(outputs.map(() => ({ code: 0, stdout: '' })));
    expect(requests).toEqual([]);
  });

  it('gives up on a core that does not answer, exits 0 and prints nothing', async () => {
    const { url, requests } = await core('hang');
    const path = join(tempDir('ide-board-hook-'), 'card.json');
    writeFileSync(path, JSON.stringify({ url, secret: 's3cret', cardId: CARD, timeoutMs: 100 }));
    const input = JSON.stringify({ ...NOTIFICATION, notification_type: 'permission_prompt' });
    expect(await run(BOARD_EVENT_SCRIPT, [path], input)).toEqual({ code: 0, stdout: '' });
    expect(requests).toHaveLength(1);
  });

  it('reports a prompt with its text, a finished tool call and the end of a turn', async () => {
    const { url, requests } = await core();
    const path = config(url);
    const base = { session_id: 'claude-1', cwd: '/work/tree' };
    const events = [
      { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'fix the login' },
      { ...base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } },
      { ...base, hook_event_name: 'Stop', stop_hook_active: false },
    ];
    for (const event of events) expect((await run(BOARD_EVENT_SCRIPT, [path], JSON.stringify(event))).code).toBe(0);
    expect(posted(requests)).toMatchObject([
      { cardId: CARD, signal: 'prompt', prompt: 'fix the login', cwd: '/work/tree', sessionId: 'claude-1' },
      { cardId: CARD, signal: 'tool-done' },
      { cardId: CARD, signal: 'turn-end' },
    ]);
  });
});

describe('board-notify hook script', () => {
  const COMPLETE = {
    type: 'agent-turn-complete', 'thread-id': '019a2b3c-thread', 'turn-id': 'turn-1', cwd: '/work/tree',
    'input-messages': ['fix the login'], 'last-assistant-message': 'Done.',
  };

  it('posts turn-end with the thread id when codex finishes a turn', async () => {
    const { url, requests } = await core();
    expect(await run(BOARD_NOTIFY_SCRIPT, [config(url), JSON.stringify(COMPLETE)])).toEqual({ code: 0, stdout: '' });
    expect(requests.map((r) => [r.method, r.url, r.authorization])).toEqual([['POST', '/board-event', 'Bearer s3cret']]);
    expect(posted(requests)).toEqual([{ cardId: CARD, signal: 'turn-end', cwd: '/work/tree', sessionId: '019a2b3c-thread', prompt: 'fix the login' }]);
  });

  it("sends the turn's first non-empty input message as its prompt, cut to 4000 characters, and no prompt without one", async () => {
    const { url, requests } = await core();
    const path = config(url);
    await run(BOARD_NOTIFY_SCRIPT, [path, JSON.stringify({ ...COMPLETE, 'input-messages': ['', ' \n', 7, 'x'.repeat(5000), 'later'] })]);
    await run(BOARD_NOTIFY_SCRIPT, [path, JSON.stringify({ ...COMPLETE, 'input-messages': [] })]);
    expect(posted(requests).map((body) => (body as { prompt?: string }).prompt)).toEqual(['x'.repeat(4000), undefined]);
  });

  it('prints nothing when the core answers with a body', async () => {
    const { url } = await core({ status: 200, text: '{"decision":"block"}' });
    expect(await run(BOARD_NOTIFY_SCRIPT, [config(url), JSON.stringify(COMPLETE)])).toEqual({ code: 0, stdout: '' });
  });

  it('ignores any other notification and an argument that is not JSON', async () => {
    const { url, requests } = await core();
    const path = config(url);
    expect(await run(BOARD_NOTIFY_SCRIPT, [path, JSON.stringify({ ...COMPLETE, type: 'approval-requested' })])).toEqual({ code: 0, stdout: '' });
    expect(await run(BOARD_NOTIFY_SCRIPT, [path, 'not json'])).toEqual({ code: 0, stdout: '' });
    expect(requests).toEqual([]);
  });
});
