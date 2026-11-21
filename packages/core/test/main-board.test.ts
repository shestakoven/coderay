import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it, onTestFinished } from 'vitest';
import { WebSocket } from 'ws';
import { DEFAULT_COLUMNS, type BoardView, type CardStatus, type LaunchSettingsView, type ServerMessage } from '@ide/protocol';
import { projectDir } from '../src/home';
import { isAlive } from '../src/os-process';
import { FAKE_OPENCODE } from './fake-opencode/fake';
import { argValue, FAKE_CLAUDE, readRecords } from './fake-claude/fake';
import { fixture, pinBackgroundAi, tempDir, waitFor } from './helpers';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const REPO = fileURLToPath(new URL('../../..', import.meta.url));

interface Client {
  messages: ServerMessage[];
  send: (message: object) => void;
}

interface StartOptions {
  base?: string;
  env?: Record<string, string>;
  // Runs opencode as a stand-in whose card is a bare terminal; its server calls go to the fake opencode.
  opencode?: boolean;
}

const OPENCODE_CARD = `#!/usr/bin/env node
const [first] = process.argv.slice(2);
if (first === '--version' || first === 'serve') await import(${JSON.stringify(pathToFileURL(FAKE_OPENCODE).href)});
else {
  process.stdout.write('OPENCODE CARD READY\\r\\n');
  process.stdin.setRawMode?.(true);
  process.stdin.resume();
  await new Promise(() => {});
}
`;

async function startMain(options: StartOptions = {}) {
  const base = options.base ?? tempDir('main-board-');
  const root = join(base, 'project');
  const bin = join(base, 'bin');
  const record = join(base, 'fake-record.jsonl');
  const opencodeCard = join(base, 'opencode-card.mjs');
  if (options.base === undefined) {
    mkdirSync(bin);
    mkdirSync(join(base, 'ui'));
    mkdirSync(root);
    writeFileSync(join(root, 'notes.txt'), 'notes\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    pinBackgroundAi(join(base, 'home'));
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    mkdirSync(join(base, 'user'));
    writeFileSync(opencodeCard, OPENCODE_CARD);
    chmodSync(opencodeCard, 0o755);
  }
  const child: ChildProcess = spawn(
    process.execPath,
    ['--import', 'tsx', MAIN, '--project', root, '--ide-home', join(base, 'home'), '--port', '0', '--ui', join(base, 'ui'), '--claude', FAKE_CLAUDE, '--no-codex', ...(options.opencode ? ['--opencode', opencodeCard] : ['--no-opencode'])],
    {
      cwd: REPO,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        HOME: join(base, 'user'), CLAUDE_CONFIG_DIR: join(base, 'claude-config'),
        FAKE_CLAUDE_SCENARIO: fixture('stream/text-then-wait.jsonl'), FAKE_CLAUDE_RECORD: record, IDE_DEFAULT_MODEL: 'sonnet', ...options.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += String(chunk); });
  child.stderr?.on('data', (chunk: Buffer) => { output += String(chunk); });
  const stop = async () => {
    child.kill('SIGTERM');
    await exited;
  };
  // The claudes of the cards, by pid, as the fake claude recorded them.
  const claudes = (): number[] => readRecords(record).flatMap((entry) => (entry.pid !== undefined && entry.argv?.includes('--settings') && !entry.argv.includes('--input-format') ? [entry.pid] : []));
  onTestFinished(async () => {
    await stop();
    for (const pid of claudes()) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
  });
  const url = await waitFor(() => /open: (http:\/\/127\.0\.0\.1:(\d+)\/#token=(\S+))/.exec(output) ?? undefined, `the core address in:\n${output}`, 60_000);
  const connect = async (): Promise<Client> => {
    const socket = new WebSocket(`ws://127.0.0.1:${url[2]}/ws?token=${url[3]}`);
    onTestFinished(() => socket.terminate());
    const messages: ServerMessage[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(String(data)) as ServerMessage));
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    return { messages, send: (message) => socket.send(JSON.stringify(message)) };
  };
  return { base, client: await connect(), connect, stop, claudes, record };
}

const boardOf = (client: Client): BoardView | undefined => client.messages.findLast((message) => message.type === 'board.snapshot')?.board;

const waitBoard = (client: Client, test: (board: BoardView) => boolean, label: string): Promise<BoardView> =>
  waitFor(() => {
    const board = boardOf(client);
    return board !== undefined && test(board) ? board : undefined;
  }, label, 30_000);

const columnNamed = (board: BoardView, name: string) => board.columns.find((column) => column.name === name)!;

const launchViewOf = (client: Client): LaunchSettingsView | undefined => client.messages.findLast((message) => message.type === 'launch.settings')?.view;

// The status the card showed in each board snapshot a client got, one entry per change.
const statuses = (client: Client, cardId: string): CardStatus[] => {
  const seen: CardStatus[] = [];
  for (const message of client.messages) {
    const status = message.type === 'board.snapshot' ? message.board.cards[cardId]?.status : undefined;
    if (status !== undefined && seen.at(-1) !== status) seen.push(status);
  }
  return seen;
};

const terminalText = (client: Client, id: string): string =>
  client.messages.map((message) => (message.type === 'terminal.output' && message.id === id ? message.data : '')).join('');

const errorsOf = (client: Client) => client.messages.flatMap((message) => (message.type === 'error' || message.type === 'board.error' ? [message] : []));

const launchedAt = new Map<string, number>();

// The core refuses a button answer until a launch's first startup check, 2 s in, has run.
const startupChecked = (cardId: string): Promise<boolean> => waitFor(() => Date.now() - launchedAt.get(cardId)! > 2_000, 'the startup check of the session', 30_000);

async function startCard(main: { client: Client }, requestId = 'new-1', fields: object = {}): Promise<string> {
  const board = await waitBoard(main.client, (b) => b.columns.length > 0, 'the board');
  main.client.send({ type: 'board.session.new', requestId, columnId: board.columns[0]!.id, engine: 'claude', accountId: null, model: null, cols: 100, rows: 30, ...fields });
  const started = await waitFor(
    () => main.client.messages.find((message) => (message.type === 'board.session.started' || message.type === 'board.error') && message.requestId === requestId),
    `the answer to ${requestId}`,
    30_000,
  );
  if (started.type !== 'board.session.started') throw new Error(`the session did not start: ${JSON.stringify(started)}`);
  launchedAt.set(started.cardId, Date.now());
  return started.cardId;
}

const prompt = (client: Client, cardId: string, text: string) => client.send({ type: 'terminal.input', id: cardId, data: `${text}\r` });

const controlFile = (main: { base: string }): string => join(projectDir(join(main.base, 'home'), join(main.base, 'project')), 'board-control.json');

// The span a review counts from is recorded at the card's first launch; an edit made before that would not count.
const waitSpan = (main: { base: string }, cardId: string): Promise<true> =>
  waitFor(() => {
    try {
      const cards = (JSON.parse(readFileSync(controlFile(main), 'utf8')) as { cards: Record<string, { spans?: Record<string, unknown> }> }).cards;
      return Object.keys(cards[cardId]?.spans ?? {}).length > 0 ? true : undefined;
    } catch {
      return undefined;
    }
  }, 'the launch span recorded', 30_000);

const resultOf = (client: Client, requestId: string) =>
  waitFor(
    () => client.messages.find((message) => (message.type === 'board.control.result' || message.type === 'board.review.result') && message.requestId === requestId),
    `the answer to ${requestId}`,
    30_000,
  );

describe('main.ts and the session board', { timeout: 120_000 }, () => {
  it('broadcasts the board to every client', async () => {
    const main = await startMain();
    const second = await main.connect();
    for (const client of [main.client, second]) {
      const board = await waitBoard(client, () => true, 'the board on connect');
      expect(board.columns.map((column) => column.name)).toEqual([...DEFAULT_COLUMNS]);
      await waitFor(() => launchViewOf(client), 'the launch settings on connect');
      expect(launchViewOf(client)?.effective.permission).toBe('cli');
    }
    const column = columnNamed(boardOf(main.client)!, 'Review');
    main.client.send({ type: 'board.column.rename', columnId: column.id, name: 'Testing' });
    for (const client of [main.client, second]) {
      const board = await waitBoard(client, (b) => b.columns.some((c) => c.name === 'Testing'), 'the renamed column');
      expect(board.columns.map((c) => c.name)).toEqual(['To do', 'In progress', 'Testing', 'Done']);
    }
  });

  it('runs a claude card and follows its turn', async () => {
    const main = await startMain({ env: { FAKE_CLAUDE_TUI_SLOW_MS: '1500' } });
    const cardId = await startCard(main);
    await waitFor(() => terminalText(main.client, cardId).includes('FAKE CLAUDE INTERACTIVE'), 'the output of the claude of the card', 30_000);
    expect(boardOf(main.client)!.cards[cardId]).toMatchObject({ engine: 'claude', status: 'idle' });
    prompt(main.client, cardId, 'refactor everything');
    await waitBoard(main.client, (b) => b.cards[cardId]?.status === 'working', 'the card working');
    await waitBoard(main.client, (b) => b.cards[cardId]?.status === 'unread', 'the card unread');
    expect(statuses(main.client, cardId).slice(-2)).toEqual(['working', 'unread']);
    expect(boardOf(main.client)!.cards[cardId]).toMatchObject({ title: 'refactor everything', titleSource: 'prompt' });
    await waitFor(() => terminalText(main.client, cardId).includes('fake answer to: refactor everything'), 'the answer in the output of the card');
    expect(errorsOf(main.client)).toEqual([]);
  });

  it('follows a /clear inside the card: the conversation is new at once, its context is read from the new transcript, Resume resumes the new session', async () => {
    const main = await startMain({ env: { FAKE_CLAUDE_TUI_USAGE: '10000' } });
    const cardId = await startCard(main);
    await waitBoard(main.client, (b) => b.cards[cardId]?.control.mcpConnected === true, 'the card connected to coderay');
    const plan = { title: 'Add the notes', summary: 'Notes go in a new file.', parts: [{ path: 'notes.txt', role: 'the notes today', kind: 'change' }] };
    const board = (test: (card: BoardView['cards'][string]) => boolean, label: string) => waitBoard(main.client, (b) => b.cards[cardId] !== undefined && test(b.cards[cardId]), label);

    prompt(main.client, cardId, 'one');
    await board((card) => card.control.context?.used === 10_000, 'the context of the first answer');
    prompt(main.client, cardId, `/plan ${JSON.stringify(plan)}`);
    await board((card) => card.control.plan?.status === 'pending' && card.control.context?.used === 20_000, 'the plan pending, the context of the two answers');
    const first = boardOf(main.client)!.cards[cardId]!.engineSessionId;

    prompt(main.client, cardId, '/clear');
    await waitFor(() => /cleared: session \S+/.test(terminalText(main.client, cardId)), 'the clear on the screen', 30_000);
    const cleared = /cleared: session (\S+)/.exec(terminalText(main.client, cardId))![1]!;
    expect(cleared).not.toBe(first);
    const fresh = await board((card) => card.engineSessionId === cleared && card.control.context === null && card.control.plan?.status !== 'pending', 'the card on the new session, its plan closed, its context gone');
    expect(fresh.cards[cardId]!.status).not.toBe('needs-you');

    prompt(main.client, cardId, 'hi');
    await board((card) => card.control.context?.used === 10_000, 'the context of the new transcript');
    expect(boardOf(main.client)!.cards[cardId]).toMatchObject({ engineSessionId: cleared, titleSource: 'prompt' });

    main.client.send({ type: 'board.session.stop', cardId });
    await board((card) => card.status === 'stopped', 'the card stopped');
    main.client.send({ type: 'board.session.resume', requestId: 'resume-1', cardId, cols: 100, rows: 30 });
    await waitFor(() => readRecords(main.record).find((entry) => entry.argv?.includes('--resume')), 'the resumed claude', 30_000);
    const argv = readRecords(main.record).find((entry) => entry.argv?.includes('--resume'))!.argv!;
    expect(argv[argv.indexOf('--resume') + 1]).toBe(cleared);
    expect(errorsOf(main.client)).toEqual([]);
  });

  it('keeps the board across a core restart and resumes a stopped card', async () => {
    const first = await startMain();
    const cardId = await startCard(first);
    first.client.send({ type: 'board.card.rename', cardId, title: 'Keep me' });
    const before = await waitBoard(first.client, (b) => b.cards[cardId]?.title === 'Keep me', 'the card renamed');
    await first.stop();

    const second = await startMain({ base: first.base });
    const board = await waitBoard(second.client, () => true, 'the board after the restart');
    expect(board.columns.map((column) => [column.name, column.cardIds])).toEqual(before.columns.map((column) => [column.name, column.cardIds]));
    expect(board.cards[cardId]).toMatchObject({ title: 'Keep me', titleSource: 'owner', engine: 'claude', status: 'stopped' });
    expect(second.claudes().filter((pid) => isAlive(pid))).toEqual([]);

    second.client.send({ type: 'board.session.resume', requestId: 'resume-1', cardId, cols: 100, rows: 30 });
    await waitFor(
      () => second.client.messages.find((message) => message.type === 'board.session.started' && message.requestId === 'resume-1' && message.cardId === cardId),
      'the resume answered',
      30_000,
    );
    await waitFor(() => terminalText(second.client, cardId).includes('resumed the conversation'), 'the resumed claude of the card', 30_000);
    await waitBoard(second.client, (b) => b.cards[cardId]?.status === 'idle', 'the card running again');
  });

  it('board.session.reload restarts the running claude of a card in the same card and answers started', async () => {
    const main = await startMain();
    const cardId = await startCard(main);
    const [first] = await waitFor(() => (main.claudes().length === 1 ? main.claudes() : undefined), 'the claude of the card', 30_000) as [number];

    main.client.send({ type: 'board.session.reload', requestId: 'reload-1', cardId, cols: 100, rows: 30 });

    await waitFor(
      () => main.client.messages.find((message) => message.type === 'board.session.started' && message.requestId === 'reload-1' && message.cardId === cardId),
      'the reload answered',
      30_000,
    );
    await waitFor(() => main.claudes().length === 2, 'the second claude of the card', 30_000);
    await waitFor(() => !isAlive(first), 'the first claude gone', 30_000);
    await waitBoard(main.client, (b) => b.cards[cardId]?.status === 'idle', 'the card running again');
    expect(Object.keys(boardOf(main.client)!.cards)).toEqual([cardId]);
    expect(errorsOf(main.client)).toEqual([]);
  });

  it('starts a card with the account as picked: null is System, whatever the saved default is', async () => {
    const main = await startMain();
    const saved = randomUUID();
    main.client.send({ type: 'launch.settings.save', requestId: 'save-1', level: 'ide', settings: { defaultAccounts: { claude: saved } } });
    await waitFor(() => launchViewOf(main.client)?.effective.defaultAccounts.claude === saved, 'the default account saved');
    const cardId = await startCard(main);
    expect(boardOf(main.client)!.cards[cardId]?.accountId).toBeNull();
  });

  it('answers a failed request with board.error carrying its requestId', async () => {
    const main = await startMain();
    await waitBoard(main.client, () => true, 'the board');
    const columnId = boardOf(main.client)!.columns[0]!.id;
    main.client.send({ type: 'board.session.new', requestId: 'bad-account', columnId, engine: 'claude', accountId: randomUUID(), model: null, cols: 100, rows: 30 });
    main.client.send({ type: 'board.session.resume', requestId: 'bad-card', cardId: '0123456789abcdef', cols: 100, rows: 30 });
    const answers = await waitFor(() => {
      const errors = main.client.messages.filter((message) => message.type === 'board.error');
      return errors.length === 2 ? errors : undefined;
    }, 'both failures answered', 30_000);
    expect(answers.map((answer) => answer.requestId).sort()).toEqual(['bad-account', 'bad-card']);
    expect(answers.every((answer) => answer.message !== '')).toBe(true);
    expect(main.client.messages.some((message) => message.type === 'board.session.started')).toBe(false);
    expect(boardOf(main.client)!.cards).toEqual({});
  });

  it('sends the board again after a failed move or delete, so a client that moved the card ahead puts it back', async () => {
    const main = await startMain();
    await waitBoard(main.client, () => true, 'the board');
    const columnId = boardOf(main.client)!.columns[0]!.id;
    for (const message of [
      { type: 'board.card.delete', cardId: '0123456789abcdef' },
      { type: 'board.card.move', cardId: '0123456789abcdef', columnId, toIndex: 0 },
    ] as const) {
      const mark = main.client.messages.length;
      main.client.send(message);
      const after = await waitFor(() => {
        const later = main.client.messages.slice(mark);
        return later.some((m) => m.type === 'board.error') && later.some((m) => m.type === 'board.snapshot') ? later : undefined;
      }, `${message.type} answered and resynced`);
      expect(after.find((m) => m.type === 'board.error')).toMatchObject({ message: 'That card no longer exists.' });
    }
  });

  it('refuses terminal.open and terminal.close for a card id without a word', async () => {
    const main = await startMain();
    const cardId = await startCard(main);
    await waitFor(() => terminalText(main.client, cardId).includes('FAKE CLAUDE INTERACTIVE'), 'the output of the claude of the card', 30_000);
    const mark = main.client.messages.length;
    main.client.send({ type: 'terminal.open', id: cardId, cols: 80, rows: 24 });
    main.client.send({ type: 'terminal.close', id: cardId });
    // Messages of one socket are handled in order, so the answer to this one comes after anything the two above would have caused.
    main.client.send({ type: 'board.card.rename', cardId, title: 'Still here' });
    await waitBoard(main.client, (b) => b.cards[cardId]?.title === 'Still here', 'the later message handled');
    const lifecycle = main.client.messages.slice(mark).filter((message) => message.type === 'terminal.opened' || message.type === 'terminal.closed' || message.type === 'terminal.exit');
    expect(lifecycle).toEqual([]);
    expect(errorsOf(main.client)).toEqual([]);
    expect(boardOf(main.client)!.cards[cardId]?.status).toBe('idle');
    const [pid] = main.claudes() as [number];
    expect(isAlive(pid)).toBe(true);
  });

  it('marks a card stopped when its claude exits by itself', async () => {
    const main = await startMain();
    const cardId = await startCard(main);
    await waitFor(() => terminalText(main.client, cardId).includes('FAKE CLAUDE INTERACTIVE'), 'the output of the claude of the card', 30_000);
    prompt(main.client, cardId, '/exit');
    await waitBoard(main.client, (b) => b.cards[cardId]?.status === 'stopped', 'the card stopped');
    const [pid] = main.claudes() as [number];
    expect(isAlive(pid)).toBe(false);
  });

  it('marks an opencode card working when Enter is typed into its terminal', async () => {
    const main = await startMain({ opencode: true });
    const cardId = await startCard(main, 'new-1', { engine: 'opencode' });
    await waitFor(() => terminalText(main.client, cardId).includes('OPENCODE CARD READY'), 'the output of the opencode of the card', 30_000);
    expect(boardOf(main.client)!.cards[cardId]).toMatchObject({ engine: 'opencode', status: 'idle' });
    main.client.send({ type: 'terminal.input', id: cardId, data: 'fix it' });
    main.client.send({ type: 'terminal.input', id: cardId, data: '\r' });
    await waitFor(() => statuses(main.client, cardId).includes('working'), 'the card working', 30_000);
  });

  it('routes the column messages to the board', async () => {
    const main = await startMain();
    await waitBoard(main.client, () => true, 'the board');
    const names = (board: BoardView) => board.columns.map((column) => column.name);
    main.client.send({ type: 'board.column.add', name: 'Backlog' });
    const added = await waitBoard(main.client, (b) => names(b).includes('Backlog'), 'the column added');
    expect(names(added)).toEqual([...DEFAULT_COLUMNS, 'Backlog']);
    const backlog = columnNamed(added, 'Backlog');
    main.client.send({ type: 'board.column.move', columnId: backlog.id, toIndex: 0 });
    const moved = await waitBoard(main.client, (b) => names(b)[0] === 'Backlog', 'the column moved');
    expect(names(moved)).toEqual(['Backlog', ...DEFAULT_COLUMNS]);
    main.client.send({ type: 'board.column.delete', columnId: backlog.id });
    const deleted = await waitBoard(main.client, (b) => !names(b).includes('Backlog'), 'the column deleted');
    expect(names(deleted)).toEqual([...DEFAULT_COLUMNS]);
    expect(errorsOf(main.client)).toEqual([]);
  });

  it('routes the card messages to the board', async () => {
    const main = await startMain();
    const cardId = await startCard(main);
    await waitFor(() => terminalText(main.client, cardId).includes('FAKE CLAUDE INTERACTIVE'), 'the output of the claude of the card', 30_000);
    const review = columnNamed(boardOf(main.client)!, 'Review');
    expect(boardOf(main.client)!.columns[0]!.cardIds).toEqual([cardId]);

    main.client.send({ type: 'board.card.rename', cardId, title: 'Fix the login' });
    await waitBoard(main.client, (b) => b.cards[cardId]?.title === 'Fix the login', 'the card renamed');
    expect(boardOf(main.client)!.cards[cardId]?.titleSource).toBe('owner');

    main.client.send({ type: 'board.card.color', cardId, color: 'teal' });
    await waitBoard(main.client, (b) => b.cards[cardId]?.color === 'teal', 'the card coloured');
    main.client.send({ type: 'board.card.color', cardId, color: null });
    await waitBoard(main.client, (b) => !b.cards[cardId]?.color, 'the card colour cleared');

    main.client.send({ type: 'board.card.move', cardId, columnId: review.id, toIndex: 0 });
    const moved = await waitBoard(main.client, (b) => columnNamed(b, 'Review').cardIds.includes(cardId), 'the card moved');
    expect(moved.columns.map((column) => column.cardIds)).toEqual([[], [], [cardId], []]);

    prompt(main.client, cardId, 'hello');
    await waitBoard(main.client, (b) => b.cards[cardId]?.status === 'unread', 'the card unread');
    main.client.send({ type: 'board.card.seen', cardId });
    await waitBoard(main.client, (b) => b.cards[cardId]?.status === 'idle', 'the card seen');

    main.client.send({ type: 'board.session.stop', cardId });
    await waitBoard(main.client, (b) => b.cards[cardId]?.status === 'stopped', 'the card stopped');
    const [pid] = main.claudes() as [number];
    await waitFor(() => !isAlive(pid), 'the claude of the card gone', 15_000);

    main.client.send({ type: 'board.card.delete', cardId });
    const deleted = await waitBoard(main.client, (b) => b.cards[cardId] === undefined, 'the card deleted');
    expect(deleted.columns.flatMap((column) => column.cardIds)).toEqual([]);
    expect(errorsOf(main.client)).toEqual([]);
  });

  it("gives a card's claude the coderay server: its title tool yields to the owner's name, and each launch has its own token", async () => {
    const main = await startMain();
    const cardId = await startCard(main);
    const argv = await waitFor(() => readRecords(main.record).find((entry) => argValue(entry.argv, '--mcp-config') !== undefined)?.argv, 'the claude of the card started with --mcp-config', 30_000);
    const coderay = () => (JSON.parse(readFileSync(argValue(argv, '--mcp-config')!, 'utf8')) as { mcpServers: { coderay: { url: string; headers: { Authorization: string } } } }).mcpServers.coderay;
    const { url } = coderay();
    const connect = async (authorization: string): Promise<McpClient> => {
      const client = new McpClient({ name: 'test', version: '0.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: authorization } } }));
      onTestFinished(() => client.close());
      return client;
    };
    const first = coderay().headers.Authorization;
    const agent = await connect(first);
    const retitle = async (title: string) => ((await agent.callTool({ name: 'set_chat_title', arguments: { title } })).content as { text: string }[])[0]!.text;
    const owner = async (title: string) => {
      main.client.send({ type: 'board.card.rename', cardId, title });
      await waitBoard(main.client, (b) => b.cards[cardId]?.title === title, `the card renamed to ${title}`);
    };

    expect(await retitle('Login work')).toBe('{"ok":true}');
    await waitBoard(main.client, (b) => b.cards[cardId]?.title === 'Login work', 'the card named by its agent');
    await owner('Mine');
    expect(await retitle('Agent title')).toBe('{"ok":false}');
    await owner('Mine again');
    expect(main.client.messages.some((message) => message.type === 'board.snapshot' && message.board.cards[cardId]?.title === 'Agent title')).toBe(false);

    const oldSession = agent.transport?.sessionId;
    main.client.send({ type: 'board.session.stop', cardId });
    await waitBoard(main.client, (b) => b.cards[cardId]?.status === 'stopped', 'the card stopped');
    await expect(connect(first)).rejects.toMatchObject({ code: 401 });

    main.client.send({ type: 'board.session.resume', requestId: 'resume-1', cardId, cols: 100, rows: 30 });
    await waitFor(() => main.client.messages.find((message) => message.type === 'board.session.started' && message.requestId === 'resume-1'), 'the resume answered', 30_000);
    const second = coderay().headers.Authorization;
    const ping = await fetch(url, {
      method: 'POST',
      headers: { authorization: second, 'mcp-session-id': oldSession!, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect([second === first, ping.status, (await (await connect(second)).listTools()).tools.length]).toEqual([false, 404, 3]);
  });

  it("shows a plan proposed through the card's coderay server and types the owner's answer", async () => {
    const main = await startMain();
    const cardId = await startCard(main);
    await waitBoard(main.client, (b) => b.cards[cardId]?.control.mcpConnected === true, 'the card connected to coderay');
    const plan = {
      title: 'Add the notes',
      summary: 'Notes go in a new file.',
      parts: [
        { path: 'notes.txt', role: 'the notes today', kind: 'change' },
        { path: 'src/new.ts', role: 'the new home', kind: 'new' },
        { path: 'src/gone.ts', role: 'not there', kind: 'change' },
      ],
    };

    prompt(main.client, cardId, `/plan ${JSON.stringify(plan)}`);

    const board = await waitBoard(main.client, (b) => b.cards[cardId]?.control.plan?.status === 'pending', 'the plan pending on the card');
    expect(board.cards[cardId]).toMatchObject({ status: 'needs-you', control: { plan: { revision: 1, title: 'Add the notes', gitless: false } } });
    expect(board.cards[cardId]!.control.plan!.parts.map((part) => [part.path, part.kind])).toEqual([['notes.txt', 'change'], ['src/new.ts', 'new'], ['src/gone.ts', 'missing']]);
    await waitFor(() => terminalText(main.client, cardId).includes("The plan is on the owner's screen"), 'the agent told to wait, its turn over', 30_000);

    const planId = board.cards[cardId]!.control.plan!.id;
    await startupChecked(cardId);
    main.client.send({ type: 'board.plan.answer', requestId: 'answer-1', cardId, planId, revision: 1, answer: { kind: 'approve', notes: [] } });
    const result = await waitFor(() => main.client.messages.find((message) => message.type === 'board.control.result' && message.requestId === 'answer-1'), 'the answer to the plan answer', 30_000);
    expect(result).toMatchObject({ error: null });
    await waitFor(() => terminalText(main.client, cardId).includes('fake answer to: Plan approved. Go ahead.'), 'the agent got the owner message', 30_000);
    const approved = await waitBoard(main.client, (b) => b.cards[cardId]?.control.plan?.status === 'approved', 'the plan approved');
    expect(approved.cards[cardId]!.status).not.toBe('needs-you');

    main.client.send({ type: 'board.plan.answer', requestId: 'answer-2', cardId, planId, revision: 1, answer: { kind: 'approve', notes: [] } });
    const refused = await waitFor(() => main.client.messages.find((message) => message.type === 'board.control.result' && message.requestId === 'answer-2'), 'the answer to the second plan answer', 30_000);
    expect(refused).toMatchObject({ error: 'That plan was already answered.' });

    const stored = (): Record<string, unknown> => (JSON.parse(readFileSync(join(projectDir(join(main.base, 'home'), join(main.base, 'project')), 'board-control.json'), 'utf8')) as { cards: Record<string, unknown> }).cards;
    expect(Object.keys(stored())).toEqual([cardId]);
    main.client.send({ type: 'board.session.stop', cardId });
    await waitBoard(main.client, (b) => b.cards[cardId]?.status === 'stopped', 'the card stopped');
    main.client.send({ type: 'board.card.delete', cardId });
    await waitFor(() => (Object.keys(stored()).length === 0 ? true : undefined), 'the plans of the deleted card dropped', 30_000);
    expect(errorsOf(main.client)).toEqual([]);
  });

  it('answers a plan answer that does not parse with a result carrying its requestId', async () => {
    const main = await startMain();
    await waitBoard(main.client, () => true, 'the board');

    main.client.send({ type: 'board.plan.answer', requestId: 'bad-answer', cardId: '0123456789abcdef', planId: 'x', revision: 'one', answer: { kind: 'approve', notes: [] } });

    const result = await waitFor(() => main.client.messages.find((message) => message.type === 'board.control.result' && message.requestId === 'bad-answer'), 'the result for the bad answer', 10_000);
    expect(result).toMatchObject({ error: expect.stringMatching(/\S/) });
  });

  it('tells the owner a failure of its own to try again, not what went wrong inside', async () => {
    const main = await startMain();
    const cardId = await startCard(main);
    await waitBoard(main.client, (b) => b.cards[cardId]?.control.mcpConnected === true, 'the card connected to coderay');
    prompt(main.client, cardId, `/plan ${JSON.stringify({ title: 'Edit the notes', summary: 'Small.', parts: [{ path: 'notes.txt', role: 'the notes', kind: 'change' }] })}`);
    const board = await waitBoard(main.client, (b) => b.cards[cardId]?.control.plan?.status === 'pending', 'the plan pending on the card');
    await waitFor(() => terminalText(main.client, cardId).includes("The plan is on the owner's screen"), 'the agent told to wait, its turn over', 30_000);
    // The stored plans can no longer be written.
    const directory = projectDir(join(main.base, 'home'), join(main.base, 'project'));
    chmodSync(directory, 0o500);
    onTestFinished(() => chmodSync(directory, 0o700));

    await startupChecked(cardId);
    main.client.send({ type: 'board.plan.answer', requestId: 'answer-1', cardId, planId: board.cards[cardId]!.control.plan!.id, revision: 1, answer: { kind: 'approve', notes: [] } });

    const result = await waitFor(() => main.client.messages.find((message) => message.type === 'board.control.result' && message.requestId === 'answer-1'), 'the answer to the plan answer', 30_000);
    expect(result).toMatchObject({ error: 'Something went wrong. Try again.' });
  });

  it("shows a review made through the card's coderay server, answers it and reads its diff", async () => {
    const main = await startMain();
    const cardId = await startCard(main);
    await waitBoard(main.client, (b) => b.cards[cardId]?.control.mcpConnected === true, 'the card connected to coderay');
    await waitSpan(main, cardId);
    writeFileSync(join(main.base, 'project', 'extra.txt'), 'one\ntwo\n');

    prompt(main.client, cardId, `/review ${JSON.stringify({ summary: 'Added the extra file.', files: ['extra.txt'] })}`);

    const board = await waitBoard(main.client, (b) => b.cards[cardId]?.control.review?.status === 'pending', 'the review pending on the card');
    expect(board.cards[cardId]).toMatchObject({ status: 'needs-you', control: { review: { source: 'agent', summary: 'Added the extra file.', gitless: false } } });
    expect(board.cards[cardId]!.control.review!.files.find((file) => file.path === 'extra.txt')).toMatchObject({ op: '+', added: 2, removed: 0, kind: 'no-plan' });
    await waitFor(() => terminalText(main.client, cardId).includes("The review is on the owner's screen"), 'the agent told to wait, its turn over', 30_000);
    const reviewId = board.cards[cardId]!.control.review!.id;

    main.client.send({ type: 'board.review.diff', requestId: 'diff-1', cardId, path: 'extra.txt' });
    expect(await resultOf(main.client, 'diff-1')).toMatchObject({ type: 'board.review.result', error: null, diff: { added: 2, removed: 0, binary: false, missing: false } });
    main.client.send({ type: 'board.review.diff', requestId: 'diff-2', cardId, path: 'nope.txt' });
    expect(await resultOf(main.client, 'diff-2')).toEqual({ type: 'board.review.result', requestId: 'diff-2', error: 'Could not read the diff: That file is not in this review.' });

    await startupChecked(cardId);
    main.client.send({ type: 'board.review.answer', requestId: 'answer-1', cardId, reviewId, answer: { kind: 'accept' } });
    expect(await resultOf(main.client, 'answer-1')).toEqual({ type: 'board.control.result', requestId: 'answer-1', error: null });
    await waitFor(() => terminalText(main.client, cardId).includes('fake answer to: Changes accepted.'), 'the agent got the owner message', 30_000);
    await waitBoard(main.client, (b) => b.cards[cardId]?.control.review?.status === 'accepted', 'the review accepted');
    main.client.send({ type: 'board.review.answer', requestId: 'answer-2', cardId, reviewId, answer: { kind: 'accept' } });
    expect(await resultOf(main.client, 'answer-2')).toMatchObject({ error: 'That review was already answered.' });

    main.client.send({ type: 'board.review.refresh', requestId: 'refresh-1', cardId });
    expect(await resultOf(main.client, 'refresh-1')).toEqual({ type: 'board.control.result', requestId: 'refresh-1', error: null });
    const refreshed = await waitBoard(main.client, (b) => b.cards[cardId]?.control.review?.source === 'owner', 'the on-demand review');
    expect(refreshed.cards[cardId]!.control.review).toMatchObject({ status: null, summary: null });
    expect(errorsOf(main.client)).toEqual([]);
  });

  it('tells the owner a failure of its own while answering a review to try again', async () => {
    const main = await startMain();
    const cardId = await startCard(main);
    await waitBoard(main.client, (b) => b.cards[cardId]?.control.mcpConnected === true, 'the card connected to coderay');
    prompt(main.client, cardId, `/review ${JSON.stringify({ summary: 'Nothing to show.', files: [] })}`);
    const board = await waitBoard(main.client, (b) => b.cards[cardId]?.control.review?.status === 'pending', 'the review pending on the card');
    await waitFor(() => terminalText(main.client, cardId).includes("The review is on the owner's screen"), 'the agent told to wait, its turn over', 30_000);
    // The stored reviews can no longer be written.
    const directory = projectDir(join(main.base, 'home'), join(main.base, 'project'));
    chmodSync(directory, 0o500);
    onTestFinished(() => chmodSync(directory, 0o700));

    await startupChecked(cardId);
    main.client.send({ type: 'board.review.answer', requestId: 'answer-1', cardId, reviewId: board.cards[cardId]!.control.review!.id, answer: { kind: 'accept' } });

    expect(await resultOf(main.client, 'answer-1')).toMatchObject({ type: 'board.control.result', error: 'Something went wrong. Try again.' });
  });

  it('checks a pending plan from before a core restart again once the map is ready', async () => {
    const first = await startMain();
    const cardId = await startCard(first);
    await first.stop();
    const root = join(first.base, 'project');
    const part = { path: 'notes.txt', role: 'the notes today', kind: 'change' as const };
    const plan = {
      id: '0123456789abcdef', revision: 1, title: 'Edit the notes', summary: 'Small.', status: 'pending', editedBeforeAnswer: [], worktreeOutside: false,
      indexReady: false, gitless: false, proposedAt: 1, decidedAt: null, links: [],
      parts: [{ ...part, closest: null, alreadyExists: false }],
    };
    const directory = projectDir(join(first.base, 'home'), root);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'board-control.json'), JSON.stringify({
      version: 1,
      cards: { [cardId]: { plans: [plan], review: null, spans: {}, fingerprint: null, proposals: { [plan.id]: { parts: [part], links: [], workdir: { top: root, relation: 'root' } } } } },
    }));

    const second = await startMain({ base: first.base });

    const board = await waitBoard(second.client, (b) => b.cards[cardId]?.control.plan?.indexReady === true, 'the plan checked again against the map');
    expect(board.cards[cardId]!.control.plan).toMatchObject({ id: plan.id, revision: 1, status: 'pending' });
    expect(board.cards[cardId]!.control.plan!.parts.map((p) => [p.path, p.kind])).toEqual([['notes.txt', 'change']]);
  });

  it('saves the launch settings and sends the new view to every client', async () => {
    const main = await startMain();
    const second = await main.connect();
    main.client.send({ type: 'launch.settings.save', requestId: 'save-1', level: 'project', settings: { permission: 'edits' } });
    for (const client of [main.client, second]) {
      const view = await waitFor(() => (launchViewOf(client)?.project.permission === 'edits' ? launchViewOf(client) : undefined), 'the saved launch settings', 30_000);
      expect(view).toMatchObject({ ide: {}, project: { permission: 'edits' }, effective: { permission: 'edits' } });
    }
  });

  it('stops the claude of a card when the core shuts down', async () => {
    const main = await startMain();
    const cardId = await startCard(main);
    await waitFor(() => terminalText(main.client, cardId).includes('FAKE CLAUDE INTERACTIVE'), 'the output of the claude of the card', 30_000);
    const [pid] = main.claudes() as [number];
    expect(isAlive(pid)).toBe(true);
    await main.stop();
    expect(isAlive(pid)).toBe(false);
  });
});
