import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { tempDir } from '../helpers';

const BOARD_NOTIFY_SCRIPT = fileURLToPath(new URL('../../src/hook/board-notify.mjs', import.meta.url));
const CARD = '0123456789abcdef';
const COMPLETE = JSON.stringify({
  type: 'agent-turn-complete', 'thread-id': '019a2b3c-thread', 'turn-id': 'turn-1', cwd: '/work/tree',
  'input-messages': ['fix the login'], 'last-assistant-message': 'Done.',
});

function run(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BOARD_NOTIFY_SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...env } });
    onTestFinished(() => {
      child.kill();
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.on('close', (code) => resolve({ code, stdout }));
  });
}

// The core's /board-event endpoint: answers 204 and notes whether the file the owner's command writes already existed when the post arrived.
async function core(ownerFile: string) {
  const posts: { ownerRanFirst: boolean }[] = [];
  const server = createServer((req, res) => {
    req.resume().on('end', () => {
      posts.push({ ownerRanFirst: existsSync(ownerFile) });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/board-event`, posts };
}

function hookConfig(url: string, chain: string[]): string {
  const path = join(tempDir('ide-board-notify-'), 'card.json');
  writeFileSync(path, JSON.stringify({ url, secret: 's3cret', cardId: CARD, chain }));
  return path;
}

// Stands in for the owner's own codex notify command: writes the arguments it got after the file name to that file.
function ownerCommand(dir: string, exitCode = 0): { file: string; chain: string[] } {
  const script = join(dir, 'owner-notify.mjs');
  const file = join(dir, 'owner-argv.json');
  writeFileSync(script, `import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3))); process.exit(${exitCode});`);
  return { file, chain: [process.execPath, script, file] };
}

describe('board-notify chaining to the owner notify', () => {
  it("posts then chains to the owner's notify with the payload last", async () => {
    const owner = ownerCommand(tempDir('ide-board-owner-'));
    const { url, posts } = await core(owner.file);

    expect(await run([hookConfig(url, [...owner.chain, '--tag', 'two words']), COMPLETE])).toEqual({ code: 0, stdout: '' });

    expect(posts).toEqual([{ ownerRanFirst: false }]);
    expect(JSON.parse(readFileSync(owner.file, 'utf8'))).toEqual(['--tag', 'two words', COMPLETE]);
  });

  it('exits 0 when the chain fails', async () => {
    const dir = tempDir('ide-board-owner-');
    const failing = ownerCommand(dir, 1);
    const { url, posts } = await core(failing.file);

    expect(await run([hookConfig(url, failing.chain), COMPLETE])).toEqual({ code: 0, stdout: '' });
    expect(JSON.parse(readFileSync(failing.file, 'utf8'))).toEqual([COMPLETE]);
    expect(await run([hookConfig(url, [join(dir, 'no-such-command')]), COMPLETE])).toEqual({ code: 0, stdout: '' });
    expect(posts).toHaveLength(2);
  });

  it("still runs the owner's notify when the core is down", async () => {
    const owner = ownerCommand(tempDir('ide-board-owner-'));

    expect(await run([hookConfig('http://127.0.0.1:1/board-event', owner.chain), COMPLETE])).toEqual({ code: 0, stdout: '' });

    expect(JSON.parse(readFileSync(owner.file, 'utf8'))).toEqual([COMPLETE]);
  });

  it("runs the owner's notify without the card's token, and with the rest of the environment", async () => {
    const dir = tempDir('ide-board-owner-');
    const file = join(dir, 'owner-env.json');
    const script = join(dir, 'owner-env.mjs');
    writeFileSync(script, "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], JSON.stringify({ token: process.env.CODERAY_MCP_TOKEN ?? null, kept: process.env.OWNER_KEEP ?? null }));");
    const { url } = await core(file);

    await run([hookConfig(url, [process.execPath, script, file]), COMPLETE], { CODERAY_MCP_TOKEN: 'card-secret', OWNER_KEEP: 'yes' });

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ token: null, kept: 'yes' });
  });
});

