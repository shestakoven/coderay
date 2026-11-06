import type { PlanAnswerInput, PlanNote, ReviewAnswerInput, ReviewFileKind, ReviewFileView } from '@ide/protocol';
import { BoardError } from './board-store';

// C0 controls but tab and newline, DEL and C1: an ESC would end the bracketed paste early, CR would submit half a message.
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

const ASK_WHY: Partial<Record<ReviewFileKind, (path: string) => string>> = {
  'off-plan': (path) => `Why did you change ${path}? It was not in the approved plan.`,
  'not-changed': (path) => `The plan said you would change ${path}, but it did not change. Why?`,
  unreported: (path) => `${path} changed but was not in your review. Did you change it?`,
  // Pending controller approval.
  'reported-unchanged': (path) => `You reported ${path} as changed, but it did not change. Why?`,
};

export function typeable(text: string): string {
  return text.replace(CONTROLS, '');
}

function noteLines(notes: PlanNote[]): string[] {
  let pinned = 0;
  return notes.map((note) => {
    if (note.path === null) return `- ${note.text}`;
    pinned += 1;
    return `${pinned}. ${note.path}: ${note.text}`;
  });
}

export function planAnswerText(answer: PlanAnswerInput): string {
  if (answer.kind === 'notes') return ['Not approved yet. Notes on the plan:', ...noteLines(answer.notes), 'Revise the plan and propose it again.'].join('\n');
  if (answer.notes.length === 0) return 'Plan approved. Go ahead.';
  return ['Plan approved, with notes:', ...noteLines(answer.notes)].join('\n');
}

/** `file` is the review's file at the asked path, null when the review has none there. */
export function reviewAnswerText(answer: ReviewAnswerInput, file: ReviewFileView | null): string {
  switch (answer.kind) {
    case 'accept':
      return 'Changes accepted.';
    case 'send-back':
      return ['Changes sent back. Notes:', ...answer.notes.map((note) => `- ${note}`), 'Fix these and show the review again.'].join('\n');
    case 'ask-why': {
      if (file === null) throw new BoardError('That file is not in this review.');
      const question = ASK_WHY[file.kind];
      if (question === undefined) throw new BoardError('There is nothing to ask about that file.');
      return question(file.path);
    }
  }
}

const isPlanAnswer = (answer: PlanAnswerInput | ReviewAnswerInput): answer is PlanAnswerInput => answer.kind === 'approve' || answer.kind === 'notes';

export function typedLength(answer: PlanAnswerInput | ReviewAnswerInput, file: ReviewFileView | null): number {
  return typeable(isPlanAnswer(answer) ? planAnswerText(answer) : reviewAnswerText(answer, file)).length;
}
