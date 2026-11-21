import type { CardControl } from './board-control';
import type { EngineId } from './engines';
import type { TagColor } from './tag-color';

export type CardEngine = EngineId | 'shell';

export type PermissionChoice = 'cli' | 'edits' | 'all';

export type CardStatus = 'working' | 'needs-you' | 'unread' | 'idle' | 'stopped' | 'failed';

export type TitleSource = 'default' | 'prompt' | 'owner';

export interface CardRecord {
  id: string;
  title: string;
  titleSource: TitleSource;
  engine: CardEngine;
  accountId: string | null;
  model: string | null;
  permission: PermissionChoice;
  engineSessionId: string | null;
  /** The repo top of the normalised workdir; null for a card that has none yet. */
  workTop: string | null;
  createdAt: number;
  /** Absent means no colour tag, so boards stored before the tag existed stay valid. */
  color?: TagColor | null;
}

export interface CardView extends CardRecord {
  status: CardStatus;
  workdir: { path: string; branch: string | null } | null;
  /** Whether Resume can pick the conversation up: a claude card needs its transcript on disk too. Absent means "when it has a session id". */
  resumable?: boolean;
  /** The line the CLI died with right after its launch; null unless the card is failed. */
  failure: string | null;
  control: CardControl;
}

export interface BoardColumn {
  id: string;
  name: string;
  cardIds: string[];
}

export interface BoardView {
  columns: BoardColumn[];
  cards: Record<string, CardView>;
}

/** What Settings says under "Allow edits, ask before commands": codex has no flag for exactly that mode. */
export const CODEX_EDITS_NOTE = 'Codex has no exact match: edits inside the workspace are allowed, and Codex asks for commands only when it decides to.';

export interface LaunchSettings {
  permission?: PermissionChoice;
  defaultAccounts?: Partial<Record<EngineId, string | null>>;
  /** Agents left out of the pickers; absent or empty shows every agent. Terminal is not an agent and is never hidden. */
  hiddenEngines?: EngineId[];
}

export interface LaunchSettingsView {
  ide: LaunchSettings;
  project: LaunchSettings;
  effective: { permission: PermissionChoice; defaultAccounts: Partial<Record<EngineId, string | null>>; hiddenEngines: EngineId[] };
}

export const DEFAULT_COLUMNS: readonly string[] = ['To do', 'In progress', 'Review', 'Done'];
export const MAX_COLUMNS = 12;
export const MAX_CARDS = 200;
export const MAX_BOARD_SESSIONS = 24;
export const MAX_COLUMN_NAME = 40;
export const MAX_CARD_TITLE = 80;

export type BoardClientMessage =
  | { type: 'board.column.add'; name: string }
  | { type: 'board.column.rename'; columnId: string; name: string }
  | { type: 'board.column.move'; columnId: string; toIndex: number }
  | { type: 'board.column.delete'; columnId: string }
  | { type: 'board.card.move'; cardId: string; columnId: string; toIndex: number }
  | { type: 'board.card.rename'; cardId: string; title: string }
  | { type: 'board.card.color'; cardId: string; color: TagColor | null }
  | { type: 'board.card.delete'; cardId: string }
  | { type: 'board.card.seen'; cardId: string }
  | { type: 'board.session.new'; requestId: string; columnId: string; engine: CardEngine; accountId: string | null; model: string | null; cols: number; rows: number }
  | { type: 'board.session.resume'; requestId: string; cardId: string; cols: number; rows: number }
  | { type: 'board.session.restart'; requestId: string; cardId: string; cols: number; rows: number }
  /** Stops a running card's process and starts it again in the card; answered as a resume is. */
  | { type: 'board.session.reload'; requestId: string; cardId: string; cols: number; rows: number }
  /** Answered as a resume is: board.session.started, or board.error with the reason it stayed under its account. */
  | { type: 'board.session.switch-account'; requestId: string; cardId: string; accountId: string | null; cols: number; rows: number }
  | { type: 'board.session.stop'; cardId: string }
  | { type: 'launch.settings.save'; requestId: string; level: 'ide' | 'project'; settings: LaunchSettings };

export type BoardServerMessage =
  | { type: 'board.snapshot'; board: BoardView }
  | { type: 'board.session.started'; requestId: string; cardId: string }
  | { type: 'board.error'; requestId: string | null; message: string }
  | { type: 'launch.settings'; view: LaunchSettingsView };
