import { isRecord } from '../json';
import { BodyError, isAgentRequest, readJsonBody, requireSecret } from '../server/agent-http';
import type { HttpRoute } from '../server/server';
import { isStatusSignal, type BoardEvent } from './card-status';

const MAX_BODY_BYTES = 256 * 1024;
const CARD_ID = /^[0-9a-f]{16}$/;

function parseEvent(body: unknown): BoardEvent | null {
  if (!isRecord(body) || typeof body.cardId !== 'string' || !CARD_ID.test(body.cardId) || !isStatusSignal(body.signal)) return null;
  const event: BoardEvent = { cardId: body.cardId, signal: body.signal };
  for (const key of ['prompt', 'cwd', 'sessionId'] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    event[key] = value;
  }
  return event;
}

export function boardEventRoute(options: { secret: string; onEvent: (event: BoardEvent) => void }): HttpRoute {
  requireSecret(options.secret);
  return {
    path: '/board-event',
    handle(req, res) {
      void (async () => {
        if (req.method !== 'POST' || !isAgentRequest(req, options.secret)) {
          res.writeHead(401).end();
          return;
        }
        let event: BoardEvent | null;
        try {
          event = parseEvent(await readJsonBody(req, MAX_BODY_BYTES));
        } catch (error) {
          res.writeHead(error instanceof BodyError ? error.status : 400).end();
          return;
        }
        if (event === null) {
          res.writeHead(400).end();
          return;
        }
        try {
          options.onEvent(event);
        } catch (error) {
          console.error('board: could not handle a card event', error);
        }
        res.writeHead(204).end();
      })();
    },
  };
}
