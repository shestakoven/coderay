// Observe-only hook of a board card's claude: reports what the agent does so the card can show it.
// It adds nothing to the conversation (claude puts a UserPromptSubmit hook's stdout there) and never blocks, so it prints nothing and exits 0.
import { readFileSync } from 'node:fs';

const DEFAULT_TIMEOUT_MS = 2000;
// A board event's body is small; a pasted prompt that would not fit loses its tail, not the event.
const MAX_PROMPT_CHARS = 4000;

process.on('uncaughtException', () => process.exit(0));
process.on('unhandledRejection', () => process.exit(0));

function signalOf(event) {
  switch (event.hook_event_name) {
    case 'SessionStart':
      return 'session';
    case 'UserPromptSubmit':
      return 'prompt';
    case 'PostToolUse':
      return 'tool-done';
    case 'Notification':
      return event.notification_type === 'permission_prompt' ? 'permission' : null;
    case 'Stop':
      return 'turn-end';
    default:
      return null;
  }
}

try {
  const config = JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8'));
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const event = JSON.parse(input);
  const signal = signalOf(event);
  if (signal !== null) {
    const body = { cardId: config.cardId, signal, sessionId: event.session_id, cwd: event.cwd };
    if (signal === 'prompt' && typeof event.prompt === 'string') body.prompt = event.prompt.slice(0, MAX_PROMPT_CHARS);
    await fetch(config.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  }
} catch {
  // the core is unreachable or the input is not a hook event: the agent goes on unobserved
}
process.exit(0);
