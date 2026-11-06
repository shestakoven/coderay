// Observe-only `notify` command of a board card's codex: codex appends its JSON as the last argument.
// It prints nothing and always exits 0.
import { readFileSync } from 'node:fs';

const POST_TIMEOUT_MS = 2000;
// As board-event.mjs: a pasted prompt that would not fit loses its tail, not the event.
const MAX_PROMPT_CHARS = 4000;

process.on('uncaughtException', () => process.exit(0));
process.on('unhandledRejection', () => process.exit(0));

try {
  const config = JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8'));
  const notification = JSON.parse(process.argv[3] ?? '');
  if (notification?.type === 'agent-turn-complete') {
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
} catch {
  // the core is unreachable or the argument is not codex's JSON: codex goes on unobserved
}
process.exit(0);
