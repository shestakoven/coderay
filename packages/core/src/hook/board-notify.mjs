// Observe-only `notify` command of a board card's codex: codex appends its JSON as the last argument.
// It posts, then runs the owner's own notify command, which `-c notify` replaced, with the same argument. It prints nothing and always exits 0.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const POST_TIMEOUT_MS = 2000;
const CHAIN_TIMEOUT_MS = 5000;
// As board-event.mjs: a pasted prompt that would not fit loses its tail, not the event.
const MAX_PROMPT_CHARS = 4000;

process.on('uncaughtException', () => process.exit(0));
process.on('unhandledRejection', () => process.exit(0));

// The owner's command is not the board's: it never sees the card's token.
const { CODERAY_MCP_TOKEN: _token, ...chainEnv } = process.env;

const runChain = (chain, payload) =>
  new Promise((done) => {
    const child = spawn(chain[0], [...chain.slice(1), payload], { stdio: 'ignore', env: chainEnv, timeout: CHAIN_TIMEOUT_MS, killSignal: 'SIGKILL' });
    child.on('error', done);
    child.on('close', done);
  });

async function post(config, payload) {
  const notification = JSON.parse(payload);
  if (notification?.type !== 'agent-turn-complete') return;
  const messages = Array.isArray(notification['input-messages']) ? notification['input-messages'] : [];
  const prompt = messages.find((message) => typeof message === 'string' && message.trim() !== '');
  await fetch(config.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      cardId: config.cardId, signal: 'turn-end', cwd: notification.cwd, sessionId: notification['thread-id'], prompt: prompt?.slice(0, MAX_PROMPT_CHARS),
    }),
    signal: AbortSignal.timeout(POST_TIMEOUT_MS),
  });
}

try {
  const config = JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8'));
  const payload = process.argv[3] ?? '';
  try {
    await post(config, payload);
  } catch {
    // the core is unreachable or the argument is not codex's JSON: the owner's command still gets it
  }
  const { chain } = config;
  if (Array.isArray(chain) && chain.length > 0 && chain.every((part) => typeof part === 'string')) await runChain(chain, payload);
} catch {
  // no readable config: codex goes on unobserved
}
process.exit(0);
