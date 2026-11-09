import type { CardStatus } from '@ide/protocol';

export const STATUS_SIGNALS = ['start', 'prompt', 'tool-done', 'session', 'permission', 'turn-end', 'quiet', 'seen', 'exit', 'fail', 'question'] as const;

export type StatusSignal = (typeof STATUS_SIGNALS)[number];

export const isStatusSignal = (value: unknown): value is StatusSignal => STATUS_SIGNALS.includes(value as StatusSignal);

export interface BoardEvent {
  cardId: string;
  signal: StatusSignal;
  prompt?: string;
  cwd?: string;
  sessionId?: string;
  /** Set on every 'prompt' a listener hears: true when CodeRay typed it, false for the owner's own. */
  typed?: boolean;
  /** Set on every event a listener hears from an agent that names a session id other than the one the card had: the conversation moved (/clear, /resume, /fork). */
  newSession?: boolean;
  /** Set on every 'start' a listener hears: true when the CLI picks the card's conversation up again, false for a new one. */
  resumed?: boolean;
}

export function nextStatus(status: CardStatus, signal: StatusSignal): CardStatus {
  if (status === 'stopped' || status === 'failed') return signal === 'start' ? 'idle' : status;
  switch (signal) {
    case 'start':
      return 'idle';
    case 'prompt':
    case 'tool-done':
      return 'working';
    case 'session':
      return status;
    case 'permission':
      return 'needs-you';
    case 'turn-end':
      return 'unread';
    case 'quiet':
      return status === 'working' ? 'unread' : status;
    case 'seen':
      return status === 'unread' ? 'idle' : status;
    case 'exit':
      return 'stopped';
    case 'fail':
      return 'failed';
    case 'question':
      return status === 'idle' ? 'needs-you' : status;
  }
}
