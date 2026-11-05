import { fileURLToPath } from 'node:url';

export const BOARD_EVENT_SCRIPT = fileURLToPath(new URL('./board-event.mjs', import.meta.url));
export const BOARD_NOTIFY_SCRIPT = fileURLToPath(new URL('./board-notify.mjs', import.meta.url));
