import { describe, expect, it } from 'vitest';
import type { CardStatus } from '@ide/protocol';
import { nextStatus, type StatusSignal } from '../../src/board/card-status';

const SIGNALS: StatusSignal[] = ['start', 'prompt', 'tool-done', 'permission', 'turn-end', 'quiet', 'seen', 'exit'];

describe('nextStatus', () => {
  it.each<[CardStatus, StatusSignal, CardStatus]>([
    ['working', 'start', 'idle'],
    ['stopped', 'start', 'idle'],
    ['idle', 'prompt', 'working'],
    ['unread', 'prompt', 'working'],
    ['needs-you', 'prompt', 'working'],
    ['idle', 'tool-done', 'working'],
    ['needs-you', 'tool-done', 'working'],
    ['working', 'permission', 'needs-you'],
    ['working', 'turn-end', 'unread'],
    ['needs-you', 'turn-end', 'unread'],
    ['working', 'quiet', 'unread'],
    ['idle', 'quiet', 'idle'],
    ['needs-you', 'quiet', 'needs-you'],
    ['unread', 'quiet', 'unread'],
    ['unread', 'seen', 'idle'],
    ['working', 'seen', 'working'],
    ['needs-you', 'seen', 'needs-you'],
    ['idle', 'seen', 'idle'],
    ['working', 'exit', 'stopped'],
    ['unread', 'exit', 'stopped'],
  ])('%s on %s gives %s', (status, signal, expected) => {
    expect(nextStatus(status, signal)).toBe(expected);
  });

  it('stopped ignores everything but start', () => {
    for (const signal of SIGNALS.filter((s) => s !== 'start')) expect(nextStatus('stopped', signal), signal).toBe('stopped');
    expect(nextStatus('stopped', 'start')).toBe('idle');
  });

  it('fail, question and the failed row', () => {
    const failing: CardStatus[] = ['idle', 'working'];
    for (const status of failing) expect(nextStatus(status, 'fail'), `${status} on fail`).toBe('failed');

    const asked: [CardStatus, CardStatus][] = [['idle', 'needs-you'], ['working', 'working'], ['unread', 'unread'], ['needs-you', 'needs-you'], ['stopped', 'stopped']];
    for (const [status, expected] of asked) expect(nextStatus(status, 'question'), `${status} on question`).toBe(expected);

    const others: StatusSignal[] = [...SIGNALS.filter((s) => s !== 'start'), 'fail', 'question'];
    for (const signal of others) expect(nextStatus('failed', signal), `failed on ${signal}`).toBe('failed');
    expect(nextStatus('failed', 'start')).toBe('idle');
  });
});
