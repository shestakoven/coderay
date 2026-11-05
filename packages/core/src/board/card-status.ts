import type { CardStatus } from '@ide/protocol';

export const STATUS_SIGNALS = ['start', 'prompt', 'tool-done', 'permission', 'turn-end', 'quiet', 'seen', 'exit'] as const;

export type StatusSignal = (typeof STATUS_SIGNALS)[number];

export const isStatusSignal = (value: unknown): value is StatusSignal => STATUS_SIGNALS.includes(value as StatusSignal);

export interface BoardEvent {
  cardId: string;
  signal: StatusSignal;
  prompt?: string;
  cwd?: string;
  sessionId?: string;
}

export function nextStatus(status: CardStatus, signal: StatusSignal): CardStatus {
  if (status === 'stopped') return signal === 'start' ? 'idle' : 'stopped';
  switch (signal) {
    case 'start':
      return 'idle';
    case 'prompt':
    case 'tool-done':
      return 'working';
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
  }
}
