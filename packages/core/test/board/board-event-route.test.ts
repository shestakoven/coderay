import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { boardEventRoute } from '../../src/board/board-event-route';
import type { BoardEvent } from '../../src/board/card-status';
import { startServer } from '../../src/server/server';

const CARD = '0123456789abcdef';

async function board(failing = false) {
  const events: BoardEvent[] = [];
  const route = boardEventRoute({
    secret: 's3cret',
    onEvent: (event: BoardEvent) => {
      events.push(event);
      if (failing) throw new Error('boom');
    },
  });
  const server = await startServer({ port: 0, token: 'ui', snapshot: () => null, routes: [route] });
  onTestFinished(() => server.close());
  const post = (body: unknown, authorization: string | null = 'Bearer s3cret') =>
    fetch(`http://127.0.0.1:${server.port}/board-event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(authorization === null ? {} : { authorization }) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { events, post };
}

describe('boardEventRoute', () => {
  it('refuses a call without the secret', async () => {
    const { events, post } = await board();
    const event = { cardId: CARD, signal: 'turn-end' };
    const statuses = [(await post(event, null)).status, (await post(event, 'Bearer nope')).status];
    expect([statuses, events]).toEqual([[401, 401], []]);
  });

  it('rejects an unknown signal', async () => {
    const { events, post } = await board();
    expect([(await post({ cardId: CARD, signal: 'dance' })).status, events]).toEqual([400, []]);
  });

  it('rejects a body that is not a board event', async () => {
    const { events, post } = await board();
    const bodies: unknown[] = [
      'not json', '[]', { signal: 'start' }, { cardId: CARD }, { cardId: 'xyz', signal: 'start' },
      { cardId: '0123456789abcde', signal: 'start' }, { cardId: '0123456789abcdef0', signal: 'start' }, { cardId: '0123456789abcdeg', signal: 'start' },
    ];
    const statuses: number[] = [];
    for (const body of bodies) statuses.push((await post(body)).status);
    expect([statuses, events]).toEqual([bodies.map(() => 400), []]);
  });

  it('passes a valid event on', async () => {
    const { events, post } = await board();
    const full: BoardEvent = { cardId: CARD, signal: 'prompt', prompt: 'fix the login', cwd: '/work/tree', sessionId: 'claude-1' };
    const minimal: BoardEvent = { cardId: CARD, signal: 'permission' };
    const first = await post(full);
    const second = await post(minimal);
    expect([first.status, await first.text(), second.status, events]).toEqual([204, '', 204, [full, minimal]]);
  });

  it('answers 204 even when handling the event throws', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const { events, post } = await board(true);
    const event: BoardEvent = { cardId: CARD, signal: 'turn-end' };
    expect([(await post(event)).status, events]).toEqual([204, [event]]);
  });
});
