import type { FileDiff } from './history';

export type PlanPartKind = 'read' | 'change' | 'new' | 'missing';

export interface PlanPartView {
  path: string;
  role: string;
  kind: PlanPartKind;
  closest: string | null;
  alreadyExists: boolean;
  why: string | null;
}

export interface PlanLinkView {
  from: string;
  to: string;
  source: 'code' | 'agent';
  label: string | null;
}

export type CardPlanStatus = 'pending' | 'approved' | 'notes' | 'answered' | 'superseded';

export interface CardPlanView {
  id: string;
  revision: number;
  title: string;
  summary: string;
  parts: PlanPartView[];
  links: PlanLinkView[];
  status: CardPlanStatus;
  editedBeforeAnswer: string[];
  worktreeOutside: boolean;
  indexReady: boolean;
  gitless: boolean;
  proposedAt: number;
  decidedAt: number | null;
}

export type ReviewFileKind = 'as-planned' | 'off-plan' | 'not-changed' | 'reported-unchanged' | 'unreported' | 'no-plan';

export interface ReviewFileView {
  path: string;
  op: '+' | '~' | '-';
  added: number;
  removed: number;
  binary: boolean;
  tooLarge: boolean;
  kind: ReviewFileKind;
  alsoChangedBy: string | null;
}

export interface CardReviewView {
  id: string;
  source: 'agent' | 'owner';
  summary: string | null;
  files: ReviewFileView[];
  links: PlanLinkView[];
  planId: string | null;
  status: 'pending' | 'accepted' | 'sent-back' | 'answered' | null;
  spanFrom: number;
  computedAt: number;
  decidedAt: number | null;
  worktreeOutside: boolean;
  gitless: boolean;
}

export interface CardControl {
  plan: CardPlanView | null;
  review: CardReviewView | null;
  filesChanged: number | null;
  /** `model` is the id the window could not be found for: set only when `window` is null and a model id is known. */
  context: { used: number; window: number | null; model?: string } | null;
  /** null = not known yet */
  mcpConnected: boolean | null;
}

export interface PlanNote {
  path: string | null;
  text: string;
}

export type PlanAnswerInput = { kind: 'approve'; notes: PlanNote[] } | { kind: 'notes'; notes: PlanNote[] };

export type ReviewAnswerInput = { kind: 'accept' } | { kind: 'send-back'; notes: string[] } | { kind: 'ask-why'; path: string };

export const MAX_PLAN_PARTS = 40;
export const MAX_PLAN_LINKS = 80;
export const MAX_PLAN_ROLE = 120;
export const MAX_PART_WHY = 300;
export const MAX_LINK_LABEL = 60;
export const MAX_PLAN_TITLE = 80;
export const MAX_PLAN_SUMMARY = 2000;
export const MAX_REVIEW_FILES = 500;
export const MAX_DRAWN_PARTS = 40;
export const MAX_NOTE = 500;
export const MAX_NOTES = 40;
export const MAX_TYPED = 8000;

/** What the core types for a review sent back: the UI keeps a note within what one answer can type. */
export function sendBackText(notes: string[]): string {
  return ['Changes sent back. Notes:', ...notes.map((note) => `- ${note}`), 'Fix these and show the review again.'].join('\n');
}

function noteLines(notes: PlanNote[]): string[] {
  let pinned = 0;
  return notes.map((note) => {
    if (note.path === null) return `- ${note.text}`;
    pinned += 1;
    return `${pinned}. ${note.path}: ${note.text}`;
  });
}

/** What the core types for a plan answer: the UI measures its notes against the same text. */
export function planAnswerText(answer: PlanAnswerInput): string {
  if (answer.kind === 'notes') return ['Not approved yet. Notes on the plan:', ...noteLines(answer.notes), 'Revise the plan and propose it again.'].join('\n');
  if (answer.notes.length === 0) return 'Plan approved. Go ahead.';
  return ['Plan approved, with notes:', ...noteLines(answer.notes)].join('\n');
}

/** The one refusal for an answer longer than the terminal takes. */
export const tooLongText = (length: number): string => `Your notes are too long to type: ${length} of ${MAX_TYPED} characters.`;

export type BoardControlClientMessage =
  | { type: 'board.plan.answer'; requestId: string; cardId: string; planId: string; revision: number; answer: PlanAnswerInput }
  | { type: 'board.review.answer'; requestId: string; cardId: string; reviewId: string; answer: ReviewAnswerInput }
  | { type: 'board.review.refresh'; requestId: string; cardId: string }
  | { type: 'board.review.diff'; requestId: string; cardId: string; path: string };

export type BoardControlServerMessage =
  /** Answers plan.answer, review.answer and review.refresh. */
  | { type: 'board.control.result'; requestId: string; error: string | null }
  | { type: 'board.review.result'; requestId: string; error: string | null; diff?: FileDiff };

export const EMPTY_CONTROL: CardControl = { plan: null, review: null, filesChanged: null, context: null, mcpConnected: null };
