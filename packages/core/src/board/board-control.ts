import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { EMPTY_CONTROL, MAX_REVIEW_FILES, MAX_TYPED, planAnswerText, tooLongText } from '@ide/protocol';
import type {
  CardControl, CardPlanStatus, CardPlanView, CardReviewView, FileDiff, FileEdge, PlanAnswerInput, PlanLinkView, ReviewAnswerInput, ReviewFileKind, ReviewFileView,
} from '@ide/protocol';
import { projectPrefix } from '../gate/worktrees';
import { createRun, type GitRun } from '../git/git-run';
import type { ShadowRepo } from '../history/shadow';
import { EMPTY_DIFF } from '../history/unified-diff';
import { reviewAnswerText, typedLength } from './answer-text';
import { PROPOSE_REPLY, proposeSchema, REVIEW_REPLY, reviewSchema, type CardTools } from './board-mcp';
import type { BoardSessions } from './board-sessions';
import { BoardError } from './board-store';
import type { BoardEvent } from './card-status';
import type { CardControlRecord, CardControlStore, PlanProposal, ReviewBase, SpanBase } from './card-control-store';
import { claudeContext, codexContext, opencodeContext, rolloutPath, transcriptPath, type ContextUse } from './context-use';
import { editedSince, fingerprint } from './dirty-fingerprint';
import { engineHome, opencodeModelsPath } from './engine-home';
import { checkPlan, normalizePlanPath, type PlanCheck, type PlanPartInput } from './plan-check';
import { compareReview, type OtherReport } from './review-compare';
import { mergeSpans, recordSpan, spanDiff, spanFiles, type SpanEntry } from './review-span';
import { toRootRelative, workdirOf, worktreeOutside, type Workdir } from './workdir';

export interface BoardControlOptions {
  root: string;
  store: CardControlStore;
  sessions: BoardSessions;
  indexed: () => ReadonlySet<string>;
  edges: () => readonly FileEdge[];
  indexReady: () => boolean;
  git?: (cwd: string) => GitRun;
  now?: () => number;
  newId?: () => string;
  /** Keeps the content of the files dirty when a span starts; without it no span is recorded. */
  shadow?: () => Promise<ShadowRepo>;
  /** Told to the owner when an answer they gave from the card could not be typed after all. */
  notify?: (message: string) => void;
  /** How long after a turn end the card's changed files are counted; turn ends within it share one count. */
  debounceMs?: number;
}

const WORKING = 'The agent is still working. Wait for it to finish, or answer in the terminal.';
const ASKING = 'The agent is asking something in the terminal. Answer it there first.';
const NOT_RUNNING = 'That session is not running.';
const REPLACED = 'That plan was replaced by a newer one.';
const EARLIER = 'This plan was for an earlier conversation.';
const ANSWERED = 'That plan was already answered.';
const REVIEW_REPLACED = 'That review was replaced by a newer one.';
const REVIEW_EARLIER = 'This review was for an earlier conversation.';
const REVIEW_ANSWERED = 'That review was already answered.';
const ON_DEMAND = 'An on-demand review has nothing to answer.';
const NOT_IN_REVIEW = 'That file is not in this review.';
const WORKDIR_GONE = 'The worktree that file changed in is gone.';
const GONE = 'This card is no longer on the board.';
const MAX_EDITED = 50;
const DEBOUNCE_MS = 1000;
const READ = { readOnly: true };
// An agent's review lists its own files under these kinds; the other two come from git and the plan.
const REPORTED: ReadonlySet<ReviewFileKind> = new Set(['as-planned', 'off-plan', 'reported-unchanged', 'no-plan']);
const UNCHANGED: ReadonlySet<ReviewFileKind> = new Set(['reported-unchanged', 'not-changed']);

/** The card's changed files and the span bases they were counted against, keyed by workdir top. */
interface Counted { entries: SpanEntry[]; spans: Record<string, SpanBase> }

/** A review just computed, what it was counted against, and the count run it belongs to. */
interface Built { review: CardReviewView; counted: Counted | null; run: number }

/** The session an answer was given to: its launch and its conversation. */
interface AnsweredIn { launch: number; conversation: number }

// The review's own changed files and the span bases they were counted against; null when nothing was counted.
function baseOf(review: CardReviewView, counted: Counted | null): ReviewBase | null {
  if (counted === null) return null;
  const listed = new Set(review.files.map((file) => file.path));
  return { reviewId: review.id, spans: counted.spans, counted: Object.fromEntries(counted.entries.flatMap((entry) => (listed.has(entry.path) ? [[entry.path, entry.workdir]] : []))) };
}

const fromEarlier = (record: CardControlRecord, plan: CardPlanView): boolean => plan.revision <= (record.earlierThrough ?? 0);

// The card's plan: its latest revision, and once a new conversation began without one, the last of the earlier, read-only.
function cardPlan(record: CardControlRecord): CardPlanView | null {
  const last = record.plans.at(-1);
  if (last !== undefined && fromEarlier(record, last)) return { ...last, status: 'superseded' };
  return record.plans.findLast((plan) => plan.status !== 'superseded') ?? null;
}
// A worktree's admin folder is made with it; mtime stands in where the file system keeps no birth time.
const createdAt = (found: Stats): number => (found.birthtimeMs > 0 ? found.birthtimeMs : found.mtimeMs);
const isFile = (path: string): Promise<boolean> => stat(path).then((found) => found.isFile(), () => false);
const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((item, i) => item === b[i]);
const sameContext = (a: ContextUse | null, b: ContextUse | null): boolean => a === b || (a !== null && b !== null && a.used === b.used && a.window === b.window && a.model === b.model);

function withPlan(record: CardControlRecord, planId: string, change: Partial<CardPlanView>): CardControlRecord {
  return { ...record, plans: record.plans.map((plan) => (plan.id === planId ? { ...plan, ...change } : plan)) };
}

function withoutProposal(record: CardControlRecord, planId: string): CardControlRecord {
  const proposals = { ...record.proposals };
  delete proposals[planId];
  return { ...record, proposals };
}

async function committedSince(run: GitRun, from: string | null, to: string | null): Promise<string[]> {
  if (to === null || from === to) return [];
  const args = from === null ? ['ls-tree', '-r', '--name-only', '-z', to] : ['diff', '--name-only', '--no-renames', '-z', from, to];
  try {
    return (await run(args, READ)).split('\0').filter((path) => path !== '');
  } catch (error) {
    console.error(`board: could not list the commits since the plan: ${String(error)}`);
    return [];
  }
}

export class BoardControl {
  private readonly options: BoardControlOptions;
  private readonly git: (cwd: string) => GitRun;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly listeners = new Set<(cardId: string) => void>();
  // The fingerprint each card's latest proposal is still taking: a turn-end compares only once it is in.
  private readonly watching = new Map<string, Promise<void>>();
  private readonly editChecks = new Map<string, number>();
  private readonly rechecking = new Set<string>();
  private readonly removed = new Set<string>();
  // Counts each card's new conversations: a proposal checked across one belongs to the conversation that ended.
  private readonly conversations = new Map<string, number>();
  // Each card's spans are taken one after another, so a fresh span never races one still being taken.
  private readonly spanJobs = new Map<string, Promise<void>>();
  // The cwd each card last reported: its workdir is worked out once per move, not once per hook.
  private readonly lastCwd = new Map<string, string>();
  // Counts each card's launches: an answer typed after a wait goes only into the process the owner answered.
  private readonly launches = new Map<string, number>();
  private readonly counts = new Map<string, number | null>();
  private readonly countTimers = new Map<string, NodeJS.Timeout>();
  // Numbers each card's counts as they start: a slow one that ends after a newer one is dropped.
  private readonly countRuns = new Map<string, number>();
  // The plan each card's button approval is to be typed for, once its spans are taken.
  private readonly awaiting = new Map<string, string>();
  private readonly contexts = new Map<string, ContextUse>();
  private readonly contextTimers = new Map<string, NodeJS.Timeout>();
  // Numbers each card's context reads as they start: a slow one that ends after a newer one is dropped.
  private readonly contextRuns = new Map<string, number>();
  // The models whose window is unknown, logged once per card.
  private readonly unknownWindows = new Map<string, Set<string>>();
  // The rollout each codex card's session was found in: the sessions tree is walked again only for a new session, a new home or a file gone.
  private readonly rollouts = new Map<string, { sessionId: string; home: string; path: string }>();
  private readonly debounceMs: number;

  constructor(options: BoardControlOptions) {
    this.options = options;
    this.git = options.git ?? createRun;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => randomBytes(8).toString('hex'));
    this.debounceMs = options.debounceMs ?? DEBOUNCE_MS;
    options.sessions.onSignal((cardId, event) => this.heard(cardId, event));
  }

  /** The coderay tools of one card; the title tool is the board's own. */
  toolsFor(cardId: string): Omit<CardTools, 'setTitle'> {
    return {
      propose: (raw) => this.propose(cardId, raw),
      review: (raw) => this.review(cardId, raw),
    };
  }

  answerPlan(cardId: string, planId: string, revision: number, answer: PlanAnswerInput): void {
    const status = this.options.sessions.liveStatus(cardId);
    if (status === null) throw new BoardError(NOT_RUNNING);
    const record = this.options.store.read(cardId);
    const asked = record.plans.find((plan) => plan.id === planId);
    if (asked !== undefined && fromEarlier(record, asked)) throw new BoardError(EARLIER);
    const plan = cardPlan(record);
    if (plan === null || plan.id !== planId || plan.revision !== revision) throw new BoardError(REPLACED);
    if (plan.status !== 'pending') throw new BoardError(ANSWERED);
    if (answer.kind === 'notes' && answer.notes.length === 0) throw new BoardError('Add a note first.');
    const length = typedLength(answer, null);
    if (length > MAX_TYPED) throw new BoardError(tooLongText(length));
    // Typed into an open permission prompt, the answer would approve a tool call the owner never saw.
    if (status === 'needs-you') throw new BoardError(ASKING);
    if (status === 'working') throw new BoardError(WORKING);
    // Stored first: a decision that cannot be kept types nothing.
    const decision = answer.kind === 'approve' ? 'approved' : 'notes';
    this.store(cardId, record, plan.id, decision);
    const session = this.sessionOf(cardId);
    const type = (): void => {
      if (this.removed.has(cardId)) return;
      try {
        this.stillAnswerable(cardId, session);
        this.options.sessions.typeMessage(cardId, planAnswerText(answer));
      } catch (error) {
        this.options.store.write(cardId, { ...this.options.store.read(cardId), plans: record.plans, proposals: record.proposals, spans: record.spans });
        throw error;
      }
    };
    // The agent may act the instant the answer arrives: the spans of an approval are taken before it is typed.
    const spanned = decision === 'approved' ? this.freshSpans(cardId) : null;
    if (spanned === null) {
      type();
      this.emit(cardId);
      return;
    }
    this.awaiting.set(cardId, plan.id);
    this.emit(cardId);
    void spanned.then(() => {
      // A prompt the owner typed by hand meanwhile answered the plan in the terminal.
      if (this.awaiting.get(cardId) !== plan.id) return;
      this.awaiting.delete(cardId);
      type();
    }).catch((error: unknown) => {
      // The decision was undone: the card shows the plan waiting again, and the owner is told why.
      this.emit(cardId);
      this.options.notify?.(error instanceof BoardError ? error.message : 'Your answer could not be typed. Answer again.');
      console.error(`board: could not type the answer to the plan of card ${cardId}: ${String(error)}`);
    });
  }

  answerReview(cardId: string, reviewId: string, answer: ReviewAnswerInput): void {
    const status = this.options.sessions.liveStatus(cardId);
    if (status === null) throw new BoardError(NOT_RUNNING);
    const record = this.options.store.read(cardId);
    const { review } = record;
    if (review === null || review.id !== reviewId) throw new BoardError(REVIEW_REPLACED);
    if (review.source === 'owner') throw new BoardError(ON_DEMAND);
    // An agent's review loses its status only when a new conversation closes it.
    if (review.status === null) throw new BoardError(REVIEW_EARLIER);
    if (review.status !== 'pending') throw new BoardError(REVIEW_ANSWERED);
    if (answer.kind === 'send-back' && answer.notes.length === 0) throw new BoardError('Add a note first.');
    const file = answer.kind === 'ask-why' ? (review.files.find((entry) => entry.path === answer.path) ?? null) : null;
    const length = typedLength(answer, file);
    if (length > MAX_TYPED) throw new BoardError(tooLongText(length));
    if (status === 'needs-you') throw new BoardError(ASKING);
    if (status === 'working') throw new BoardError(WORKING);
    const text = reviewAnswerText(answer, file);
    // A question leaves the review open: the owner still decides once the agent explains.
    if (answer.kind === 'ask-why') {
      this.options.sessions.typeMessage(cardId, text);
      this.options.sessions.seen(cardId);
      return;
    }
    this.options.store.write(cardId, { ...record, review: { ...review, status: answer.kind === 'accept' ? 'accepted' : 'sent-back', decidedAt: this.now() } });
    try {
      this.options.sessions.typeMessage(cardId, text);
    } catch (error) {
      this.options.store.write(cardId, { ...this.options.store.read(cardId), review });
      throw error;
    }
    this.emit(cardId);
    // Answered from the card, the turn it ended is read: the card does not turn unread once the review stops holding it.
    this.options.sessions.seen(cardId);
    // Sent back, the work goes on in the same span, so the next review still shows it.
    if (answer.kind === 'accept') void this.freshSpans(cardId);
  }

  /** The owner's review of what changed in the card's spans, with nothing reported and no plan to compare with. */
  async refresh(cardId: string): Promise<void> {
    if (this.options.sessions.record(cardId) === undefined) throw new BoardError(GONE);
    const built = await this.reviewNow(cardId, 'owner', null, []);
    if (this.removed.has(cardId)) return;
    const current = this.options.store.read(cardId).review;
    // The agent's review waiting for an answer keeps its place on the card.
    if (current?.source === 'agent' && current.status === 'pending') this.setCount(cardId, built.run, built.counted);
    else this.keep(cardId, built);
    this.options.sessions.seen(cardId);
  }

  /** One file of the card's review, against the start of the span its counts came from. */
  async diff(cardId: string, path: string): Promise<FileDiff> {
    const { review, reviewBase } = this.options.store.read(cardId);
    const file = review?.files.find((entry) => entry.path === path);
    if (review === null || file === undefined) throw new BoardError(NOT_IN_REVIEW);
    if (UNCHANGED.has(file.kind)) return { ...EMPTY_DIFF };
    const base = reviewBase?.reviewId === review.id ? reviewBase : baseOf(review, await this.counted(cardId));
    const top = base?.counted[path];
    // Changed back since the review was counted.
    if (base === null || top === undefined) return { ...EMPTY_DIFF };
    const span = base.spans[top];
    const workdir = span === undefined ? null : await this.stillThere(span.workdir);
    if (span === undefined || workdir === null || this.options.shadow === undefined) throw new BoardError(WORKDIR_GONE);
    return spanDiff(this.git(workdir.top), await this.options.shadow(), span, workdir, this.options.root, path);
  }

  control(cardId: string): CardControl {
    const record = this.options.store.read(cardId);
    return {
      ...EMPTY_CONTROL, plan: cardPlan(record), review: record.review, filesChanged: this.counts.get(cardId) ?? null, context: this.contexts.get(cardId) ?? null,
      mcpConnected: this.options.sessions.mcpConnected(cardId),
    };
  }

  pending(cardId: string): boolean {
    const record = this.options.store.read(cardId);
    return cardPlan(record)?.status === 'pending' || (record.review?.source === 'agent' && record.review.status === 'pending');
  }

  /** The plan the owner approved, by button or in the terminal, in the card's current conversation; null when there is none. */
  approvedPlan(cardId: string): CardPlanView | null {
    const record = this.options.store.read(cardId);
    return record.plans.findLast((plan) => !fromEarlier(record, plan) && (plan.status === 'approved' || plan.status === 'answered')) ?? null;
  }

  /** What changed in the card's spans, merged across its workdirs; a span whose workdir is gone is left out. */
  async changedFiles(cardId: string): Promise<SpanEntry[]> {
    return (await this.counted(cardId))?.entries ?? [];
  }

  /** Checks again each pending plan proposed before the index was ready, once it is. */
  recheckPlans(): void {
    if (!this.options.indexReady()) return;
    try {
      for (const [cardId, record] of Object.entries(this.options.store.all())) {
        const plan = cardPlan(record);
        const proposal = plan === null ? undefined : record.proposals?.[plan.id];
        if (plan === null || plan.status !== 'pending' || plan.indexReady || proposal === undefined || this.rechecking.has(plan.id)) continue;
        this.rechecking.add(plan.id);
        void this.recheck(cardId, plan.id, proposal).finally(() => this.rechecking.delete(plan.id));
      }
    } catch (error) {
      console.error(`board: could not check the pending plans again: ${String(error)}`);
    }
  }

  onChange(listener: (cardId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  remove(cardId: string): void {
    this.removed.add(cardId);
    this.watching.delete(cardId);
    this.editChecks.delete(cardId);
    this.spanJobs.delete(cardId);
    this.lastCwd.delete(cardId);
    this.launches.delete(cardId);
    clearTimeout(this.countTimers.get(cardId));
    this.countTimers.delete(cardId);
    this.counts.delete(cardId);
    this.countRuns.delete(cardId);
    this.awaiting.delete(cardId);
    clearTimeout(this.contextTimers.get(cardId));
    this.contextTimers.delete(cardId);
    this.contexts.delete(cardId);
    this.contextRuns.delete(cardId);
    this.unknownWindows.delete(cardId);
    this.rollouts.delete(cardId);
    this.options.store.remove(cardId);
  }

  private async propose(cardId: string, raw: unknown): Promise<string> {
    const parsed = proposeSchema.safeParse(raw);
    if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join(' '));
    const { title, summary, parts, links = [] } = parsed.data;
    const { root } = this.options;
    const card = this.options.sessions.record(cardId);
    const conversation = this.conversations.get(cardId) ?? 0;
    const workdir = (await workdirOf(root, card?.workTop ?? root, this.git)) ?? { top: root, relation: 'root' };
    const proposal: PlanProposal = { parts, links, workdir };
    const check = await this.check(proposal);
    if (this.removed.has(cardId)) throw new Error('This card is no longer on the board.');
    if ((this.conversations.get(cardId) ?? 0) !== conversation) throw new Error(EARLIER);
    const record = this.options.store.read(cardId);
    const plan: CardPlanView = {
      id: this.newId(),
      revision: (record.plans.at(-1)?.revision ?? 0) + 1,
      title,
      summary,
      parts: check.parts,
      links: check.links,
      status: 'pending',
      editedBeforeAnswer: [],
      worktreeOutside: worktreeOutside(workdir, root),
      indexReady: check.indexReady,
      gitless: workdir.relation === 'gitless',
      proposedAt: this.now(),
      decidedAt: null,
    };
    const plans = record.plans.map((earlier) => (earlier.status === 'pending' ? { ...earlier, status: 'superseded' as const } : earlier));
    this.options.store.write(cardId, { ...record, plans: [...plans, plan], proposals: { [plan.id]: proposal }, fingerprint: null });
    this.emit(cardId);
    if (plan.gitless) this.watching.delete(cardId);
    else this.watch(cardId, plan.id, workdir);
    return PROPOSE_REPLY;
  }

  private async review(cardId: string, raw: unknown): Promise<string> {
    const parsed = reviewSchema.safeParse(raw);
    if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join(' '));
    const conversation = this.conversations.get(cardId) ?? 0;
    const built = await this.reviewNow(cardId, 'agent', parsed.data.summary, parsed.data.files);
    if (this.removed.has(cardId)) throw new Error(GONE);
    if ((this.conversations.get(cardId) ?? 0) !== conversation) throw new Error(REVIEW_EARLIER);
    this.keep(cardId, built);
    return REVIEW_REPLY;
  }

  // Every file changed in the card's spans against what was reported and, for the agent's own review, the plan it approved.
  private async reviewNow(cardId: string, source: CardReviewView['source'], summary: string | null, reported: readonly string[]): Promise<Built> {
    const { root } = this.options;
    const computedAt = this.now();
    const run = this.countRun(cardId);
    const workdir = (await workdirOf(root, this.options.sessions.record(cardId)?.workTop ?? root, this.git)) ?? { top: root, relation: 'root' as const };
    const gitless = workdir.relation === 'gitless';
    const counted = gitless ? null : await this.counted(cardId);
    const starts = Object.values(counted?.spans ?? {}).map((span) => span.at);
    const spanFrom = starts.length === 0 ? computedAt : Math.min(...starts);
    const plan = source === 'agent' ? this.approvedPlan(cardId) : null;
    // A path the project does not hold is kept as reported: git finds it unchanged.
    const paths = new Set(reported.map((path) => normalizePlanPath(path, root, workdir) ?? path));
    const files = gitless ? [] : compareReview({
      files: counted?.entries ?? [], reported: paths, plan, source, others: this.othersOf(cardId), span: { from: spanFrom, to: null },
    }).slice(0, MAX_REVIEW_FILES);
    const outside = worktreeOutside(workdir, root);
    const review: CardReviewView = {
      id: this.newId(), source, summary, files, links: outside || !this.options.indexReady() ? [] : this.codeLinks(files), planId: plan?.id ?? null,
      status: source === 'agent' ? 'pending' : null, spanFrom, computedAt, decidedAt: null, worktreeOutside: outside, gitless,
    };
    return { review, counted, run };
  }

  // Every other card's own review, so a file it reported reads as its change there, not as this card's.
  private othersOf(cardId: string): OtherReport[] {
    return Object.entries(this.options.store.all()).flatMap(([other, { review }]) => {
      const title = this.options.sessions.record(other)?.title;
      if (other === cardId || review?.source !== 'agent' || title === undefined) return [];
      const paths = new Set(review.files.flatMap((file) => (REPORTED.has(file.kind) ? [file.path] : [])));
      return [{ cardId: other, title, paths, from: review.spanFrom, to: review.decidedAt }];
    });
  }

  private codeLinks(files: readonly ReviewFileView[]): PlanLinkView[] {
    const changed = new Set(files.flatMap((file) => (UNCHANGED.has(file.kind) ? [] : [file.path])));
    const seen = new Set<string>();
    return this.options.edges().flatMap(({ from, to }) => {
      const key = `${from}\n${to}`;
      if (from === to || !changed.has(from) || !changed.has(to) || seen.has(key)) return [];
      seen.add(key);
      return [{ from, to, source: 'code' as const, label: null }];
    });
  }

  private keep(cardId: string, { review, counted, run }: Built): void {
    const { reviewBase: _earlier, ...record } = this.options.store.read(cardId);
    const base = baseOf(review, counted);
    this.options.store.write(cardId, { ...record, review, ...(base === null ? {} : { reviewBase: base }) });
    this.takeCount(cardId, run, counted);
    this.emit(cardId);
  }

  private countRun(cardId: string): number {
    const run = (this.countRuns.get(cardId) ?? 0) + 1;
    this.countRuns.set(cardId, run);
    return run;
  }

  private setCount(cardId: string, run: number, counted: Counted | null): void {
    if (this.takeCount(cardId, run, counted)) this.emit(cardId);
  }

  // True when the card's count changed.
  private takeCount(cardId: string, run: number, counted: Counted | null): boolean {
    const count = counted?.entries.length ?? null;
    if (this.countRuns.get(cardId) !== run || this.counts.get(cardId) === count) return false;
    this.counts.set(cardId, count);
    return true;
  }

  // Turn ends within one window share a count, taken at its end so it sees the last of them.
  private countLater(cardId: string): void {
    if (this.countTimers.has(cardId) || this.options.shadow === undefined || this.removed.has(cardId)) return;
    this.countTimers.set(cardId, setTimeout(() => {
      this.countTimers.delete(cardId);
      const run = this.countRun(cardId);
      this.counted(cardId).then((counted) => {
        if (!this.removed.has(cardId)) this.setCount(cardId, run, counted);
      }).catch((error: unknown) => console.error(`board: could not count the files card ${cardId} changed: ${String(error)}`));
    }, this.debounceMs));
  }

  // Null when the card keeps no span: without git, or before its first one is taken.
  private async counted(cardId: string): Promise<Counted | null> {
    await this.spanJobs.get(cardId);
    const { spans } = this.options.store.read(cardId);
    const bases = Object.values(spans);
    if (bases.length === 0 || this.options.shadow === undefined) return null;
    const shadow = await this.options.shadow();
    const entries = mergeSpans(await Promise.all(bases.map(async (span) => {
      const workdir = await this.stillThere(span.workdir);
      return workdir === null ? [] : spanFiles(this.git(workdir.top), shadow, span, workdir, this.options.root);
    })));
    return { entries, spans };
  }

  // claude may write a turn's last transcript line after its Stop hook: the read waits as the count does.
  private contextLater(cardId: string): void {
    if (this.contextTimers.has(cardId) || this.removed.has(cardId)) return;
    this.contextTimers.set(cardId, setTimeout(() => {
      this.contextTimers.delete(cardId);
      this.readContext(cardId);
    }, this.debounceMs));
  }

  private dropContext(cardId: string): void {
    clearTimeout(this.contextTimers.get(cardId));
    this.contextTimers.delete(cardId);
    this.contextRuns.set(cardId, (this.contextRuns.get(cardId) ?? 0) + 1);
    this.contexts.delete(cardId);
  }

  private readContext(cardId: string): void {
    const run = (this.contextRuns.get(cardId) ?? 0) + 1;
    this.contextRuns.set(cardId, run);
    this.contextOf(cardId).catch(() => null).then((context) => {
      if (this.removed.has(cardId) || this.contextRuns.get(cardId) !== run) return;
      if (context?.model !== undefined) this.logUnknownWindow(cardId, context.model);
      if (sameContext(this.contexts.get(cardId) ?? null, context)) return;
      if (context === null) this.contexts.delete(cardId);
      else this.contexts.set(cardId, context);
      this.emit(cardId);
    }).catch((error: unknown) => console.error(`board: could not read the context use of card ${cardId}: ${String(error)}`));
  }

  private logUnknownWindow(cardId: string, model: string): void {
    const logged = this.unknownWindows.get(cardId) ?? new Set<string>();
    this.unknownWindows.set(cardId, logged);
    if (logged.has(model)) return;
    logged.add(model);
    console.warn(`board: the context window of model ${model} is not known (card ${cardId}): its tokens are shown without a percent`);
  }

  // Read only, from the engine's own session files; null when the session or its files are not known.
  private async contextOf(cardId: string): Promise<ContextUse | null> {
    const card = this.options.sessions.record(cardId);
    const home = card === undefined ? null : this.options.sessions.homeOfCard(card);
    if (card === undefined || card.engine === 'shell' || home === null || card.engineSessionId === null) return null;
    const dir = engineHome(card.engine, home);
    if (card.engine === 'claude') return claudeContext(transcriptPath(dir, this.options.root, card.engineSessionId), card.model);
    if (card.engine === 'opencode') return opencodeContext(join(dir, 'opencode.db'), card.engineSessionId, opencodeModelsPath(home));
    const rollout = await this.rolloutOf(cardId, dir, card.engineSessionId);
    return rollout === null ? null : codexContext(rollout);
  }

  private async rolloutOf(cardId: string, codexHome: string, sessionId: string): Promise<string | null> {
    const known = this.rollouts.get(cardId);
    if (known?.sessionId === sessionId && known.home === codexHome && (await isFile(known.path))) return known.path;
    const path = await rolloutPath(codexHome, sessionId);
    if (path === null) this.rollouts.delete(cardId);
    else if (!this.removed.has(cardId)) this.rollouts.set(cardId, { sessionId, home: codexHome, path });
    return path;
  }

  private sessionOf(cardId: string): AnsweredIn {
    return { launch: this.launches.get(cardId) ?? 0, conversation: this.conversations.get(cardId) ?? 0 };
  }

  // An answer typed after a wait meets the refusals a click would meet now: the session may have ended, moved on or got busy.
  private stillAnswerable(cardId: string, session: AnsweredIn): void {
    const status = this.options.sessions.liveStatus(cardId);
    if (status === null || (this.launches.get(cardId) ?? 0) !== session.launch) throw new BoardError(NOT_RUNNING);
    if ((this.conversations.get(cardId) ?? 0) !== session.conversation) throw new BoardError(EARLIER);
    if (status === 'needs-you') throw new BoardError(ASKING);
    if (status === 'working') throw new BoardError(WORKING);
  }

  private async check(proposal: PlanProposal): Promise<PlanCheck & { indexReady: boolean }> {
    const { root } = this.options;
    const { tracked, exists } = await this.onDisk(proposal.workdir, proposal.parts);
    const indexReady = this.options.indexReady();
    const check = checkPlan({
      parts: proposal.parts, links: proposal.links, root, workdir: proposal.workdir, indexed: this.options.indexed(), tracked, exists, edges: this.options.edges(), indexReady,
    });
    return { ...check, indexReady };
  }

  // Paths come back relative to the project root; a file exists when it is a file in the workdir and git does not ignore it.
  private async onDisk(workdir: Workdir, parts: readonly PlanPartInput[]): Promise<{ tracked: ReadonlySet<string>; exists: (rel: string) => boolean }> {
    const { root } = this.options;
    const gitless = workdir.relation === 'gitless';
    const run = this.git(workdir.top);
    const tracked = gitless ? new Set<string>() : await this.tracked(run, workdir);
    const prefix = gitless ? '' : projectPrefix(root);
    const asked = new Set<string>();
    for (const part of parts) {
      const rel = normalizePlanPath(part.path, root, workdir);
      if (rel !== null && !tracked.has(rel)) asked.add(rel);
    }
    const found = await Promise.all([...asked].map(async (rel) => ((await isFile(join(workdir.top, prefix, rel))) ? rel : null)));
    const files = found.filter((rel): rel is string => rel !== null);
    const ignored = gitless || files.length === 0 ? new Set<string>() : await this.ignored(run, prefix, files);
    const existing = new Set(files.filter((rel) => !ignored.has(rel)));
    return { tracked, exists: (rel) => existing.has(rel) };
  }

  private async tracked(run: GitRun, workdir: Workdir): Promise<ReadonlySet<string>> {
    try {
      const paths = (await run(['ls-files', '-z'], READ)).split('\0');
      return new Set(paths.flatMap((path) => (path === '' ? [] : (toRootRelative(workdir, this.options.root, path) ?? []))));
    } catch (error) {
      console.error(`board: could not list the tracked files of ${workdir.top}: ${String(error)}`);
      return new Set();
    }
  }

  private async ignored(run: GitRun, prefix: string, rels: readonly string[]): Promise<ReadonlySet<string>> {
    try {
      // check-ignore refuses the literal pathspecs every run is given; ls-files takes them.
      const out = await run(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...rels.map((rel) => `${prefix}${rel}`)], READ);
      return new Set(out.split('\0').flatMap((path) => (path.startsWith(prefix) && path.length > prefix.length ? [path.slice(prefix.length)] : [])));
    } catch (error) {
      console.error(`board: could not ask git which plan files it ignores: ${String(error)}`);
      return new Set();
    }
  }

  private watch(cardId: string, planId: string, workdir: Workdir): void {
    const taking = fingerprint(this.git(workdir.top)).then((print) => {
      const record = this.options.store.read(cardId);
      const current = cardPlan(record);
      if (current?.id !== planId || current.status !== 'pending') return;
      this.options.store.write(cardId, { ...record, fingerprint: print });
    }).catch((error: unknown) => console.error(`board: could not record the files of card ${cardId} at its plan: ${String(error)}`));
    this.watching.set(cardId, taking);
  }

  private heard(cardId: string, event: BoardEvent): void {
    if (event.newSession === true) this.conversationMoved(cardId);
    if (event.signal === 'start') {
      this.launches.set(cardId, (this.launches.get(cardId) ?? 0) + 1);
      this.started(cardId, event.resumed === false);
      // A new conversation has used nothing yet: the earlier one's use leaves the card with the start.
      if (event.resumed === false) this.dropContext(cardId);
      else this.readContext(cardId);
    }
    if (event.cwd !== undefined) this.sawCwd(cardId, event.cwd);
    if (event.signal === 'prompt' && event.typed === false) this.answeredInTerminal(cardId);
    else if (event.signal === 'turn-end') {
      void this.checkEdits(cardId);
      this.countLater(cardId);
      this.contextLater(cardId);
    } else if (event.signal === 'start' && event.resumed === false) this.newConversation(cardId);
  }

  // The agent moved to another session (/clear, /resume, /fork) before this event: what the card holds of the conversation it left goes.
  private conversationMoved(cardId: string): void {
    this.newConversation(cardId);
    this.dropContext(cardId);
    this.started(cardId, true);
  }

  // The new conversation never saw the earlier plans: an answer typed into it would answer nothing, an approval there approves nothing here.
  private newConversation(cardId: string): void {
    this.conversations.set(cardId, (this.conversations.get(cardId) ?? 0) + 1);
    let record = this.options.store.read(cardId);
    const plan = cardPlan(record);
    const closesPlan = plan?.status === 'pending';
    const closesReview = record.review?.source === 'agent' && record.review.status === 'pending';
    const last = record.plans.at(-1)?.revision ?? 0;
    if (!closesPlan && !closesReview && last <= (record.earlierThrough ?? 0)) return;
    if (plan !== null && closesPlan) record = { ...withoutProposal(withPlan(record, plan.id, { status: 'superseded' }), plan.id), fingerprint: null };
    // Closed now: another card's change after this point is no longer this review's to claim.
    if (record.review !== null && closesReview) record = { ...record, review: { ...record.review, status: null, decidedAt: this.now() } };
    record = { ...record, earlierThrough: last };
    this.options.store.write(cardId, record);
    this.emit(cardId);
  }

  private answeredInTerminal(cardId: string): void {
    let record = this.options.store.read(cardId);
    const plan = cardPlan(record);
    const planPending = plan?.status === 'pending';
    const reviewPending = record.review?.source === 'agent' && record.review.status === 'pending';
    const approving = this.awaiting.get(cardId);
    this.awaiting.delete(cardId);
    if (!planPending && !reviewPending && approving === undefined) return;
    const at = this.now();
    // The approval still waiting for its spans is not typed: the owner's own prompt is the answer, and the spans taken for it stay.
    if (approving !== undefined) record = withPlan(record, approving, { status: 'answered', decidedAt: at });
    if (plan !== null && planPending) record = withoutProposal(withPlan(record, plan.id, { status: 'answered', decidedAt: at }), plan.id);
    if (record.review !== null && reviewPending) record = { ...record, review: { ...record.review, status: 'answered', decidedAt: at } };
    this.options.store.write(cardId, record);
    this.emit(cardId);
    // A review answered by hand may ask for more work rather than accept it: its span goes on.
    if (planPending) void this.freshSpans(cardId);
  }

  private store(cardId: string, record: CardControlRecord, planId: string, status: CardPlanStatus): void {
    this.options.store.write(cardId, withoutProposal(withPlan(record, planId, { status, decidedAt: this.now() }), planId));
  }

  // A card's first launch starts its span in the root; a new conversation starts over like a decision; a resume keeps the spans.
  private started(cardId: string, newConversation: boolean): void {
    const at = this.now();
    this.lastCwd.delete(cardId);
    this.spanJob(cardId, async (shadow) => {
      if (Object.keys(this.options.store.read(cardId).spans).length === 0) {
        const workdir = await workdirOf(this.options.root, this.options.root, this.git);
        if (workdir !== null) await this.addSpan(cardId, shadow, workdir, at, null);
      } else if (newConversation) {
        await this.renewSpans(cardId, shadow, at);
      }
    });
  }

  private sawCwd(cardId: string, cwd: string): void {
    if (this.lastCwd.get(cardId) === cwd) return;
    this.lastCwd.set(cardId, cwd);
    const at = this.now();
    this.spanJob(cardId, async (shadow) => {
      const workdir = await workdirOf(this.options.root, cwd, this.git);
      if (workdir === null || Object.hasOwn(this.options.store.read(cardId).spans, workdir.top)) return;
      const since = workdir.relation === 'worktree' ? await this.grownFrom(cardId, workdir) : null;
      await this.addSpan(cardId, shadow, workdir, at, since);
    }, () => {
      if (this.lastCwd.get(cardId) === cwd) this.lastCwd.delete(cardId);
    });
  }

  /** Edits from before the owner's decision never count: spans start over now. Null when no span is kept. */
  private freshSpans(cardId: string): Promise<void> | null {
    const at = this.now();
    this.lastCwd.delete(cardId);
    return this.spanJob(cardId, (shadow) => this.renewSpans(cardId, shadow, at));
  }

  // One span for the project root and one for the workdir the agent was last in, when that is another.
  private async renewSpans(cardId: string, shadow: ShadowRepo, at: number): Promise<void> {
    const { root } = this.options;
    const workTop = this.options.sessions.record(cardId)?.workTop ?? null;
    const found = await Promise.all([workdirOf(root, root, this.git), workTop === null ? null : workdirOf(root, workTop, this.git)]);
    if (found[0] === null) throw new Error('git could not tell where the project root is');
    const workdirs = new Map(found.flatMap((workdir) => (workdir === null || workdir.relation === 'gitless' ? [] : [[workdir.top, workdir] as const])));
    const spans = await Promise.all([...workdirs.values()].map((workdir) => recordSpan(this.git(workdir.top), shadow, workdir, root, at)));
    if (this.removed.has(cardId)) return;
    this.options.store.write(cardId, { ...this.options.store.read(cardId), spans: Object.fromEntries(spans.map((span) => [span.workdir, span])) });
    // The count of the spans just replaced would stay on the card until the next turn end.
    this.countLater(cardId);
  }

  // A worktree created after the root's span began, from its head, holds only work done since: it starts there, so what the
  // agent did before a hook named the worktree counts. Any other workdir starts from its own head and dirty files.
  private async grownFrom(cardId: string, workdir: Workdir): Promise<string | null> {
    const own = await workdirOf(this.options.root, this.options.root, this.git);
    const { spans } = this.options.store.read(cardId);
    const span = own !== null && Object.hasOwn(spans, own.top) ? spans[own.top]! : null;
    if (span === null || span.head === null) return null;
    const run = this.git(workdir.top);
    const created = await run(['rev-parse', '--path-format=absolute', '--git-dir'], READ).then((dir) => stat(dir.trim())).then(createdAt, () => null);
    if (created === null || created <= span.at) return null;
    const grew = await run(['merge-base', '--is-ancestor', span.head, 'HEAD'], READ).then(() => true, () => false);
    return grew ? span.head : null;
  }

  private async addSpan(cardId: string, shadow: ShadowRepo, workdir: Workdir, at: number, since: string | null): Promise<void> {
    if (workdir.relation === 'gitless') return;
    const span = since === null ? await recordSpan(this.git(workdir.top), shadow, workdir, this.options.root, at) : { workdir: workdir.top, head: since, dirty: {}, at };
    if (this.removed.has(cardId)) return;
    const record = this.options.store.read(cardId);
    this.options.store.write(cardId, { ...record, spans: { ...record.spans, [span.workdir]: span } });
  }

  // Never rejects: a span that cannot be taken is logged. Null when no span is kept.
  private spanJob(cardId: string, job: (shadow: ShadowRepo) => Promise<void>, failed?: () => void): Promise<void> | null {
    const { shadow } = this.options;
    if (shadow === undefined) return null;
    const next = (this.spanJobs.get(cardId) ?? Promise.resolve()).then(async () => {
      if (!this.removed.has(cardId)) await job(await shadow());
    }).catch((error: unknown) => {
      failed?.();
      console.error(`board: could not start the span of card ${cardId}: ${String(error)}`);
    });
    this.spanJobs.set(cardId, next);
    return next;
  }

  // A workdir removed since its span began (a worktree merged back) has nothing left to read; its commits show in the root's span.
  private async stillThere(top: string): Promise<Workdir | null> {
    if (!(await stat(top).then((found) => found.isDirectory(), () => false))) return null;
    const workdir = await workdirOf(this.options.root, top, this.git);
    return workdir !== null && workdir.top === top && workdir.relation !== 'gitless' ? workdir : null;
  }

  private async checkEdits(cardId: string): Promise<void> {
    const started = this.now();
    const at = this.options.store.read(cardId);
    const plan = cardPlan(at);
    const proposal = plan === null ? undefined : at.proposals?.[plan.id];
    if (plan === null || plan.status !== 'pending' || plan.gitless || proposal === undefined) return;
    const turn = (this.editChecks.get(cardId) ?? 0) + 1;
    this.editChecks.set(cardId, turn);
    try {
      await this.watching.get(cardId);
      const before = this.options.store.read(cardId).fingerprint;
      if (before === null) return;
      const run = this.git(proposal.workdir.top);
      const now = await fingerprint(run);
      const edited = this.shown(editedSince(before, now, await committedSince(run, before.head, now.head)));
      const record = this.options.store.read(cardId);
      const current = cardPlan(record);
      if (this.editChecks.get(cardId) !== turn || current === null || current.id !== plan.id || sameList(current.editedBeforeAnswer, edited)) return;
      // What the check saw was done before the owner's answer, however fast that answer came.
      if (current.status !== 'pending' && (current.decidedAt === null || current.decidedAt < started)) return;
      this.options.store.write(cardId, withPlan(record, plan.id, { editedBeforeAnswer: edited }));
      this.emit(cardId);
    } catch (error) {
      console.error(`board: could not check card ${cardId} for edits before the answer: ${String(error)}`);
    }
  }

  // git names files from the repository top; the plan names them from the project root.
  private shown(paths: readonly string[]): string[] {
    const prefix = projectPrefix(this.options.root);
    const sorted = paths.map((path) => (prefix === '' ? path : posix.relative(prefix, path))).sort();
    return sorted.length > MAX_EDITED ? [...sorted.slice(0, MAX_EDITED), '…'] : sorted;
  }

  private async recheck(cardId: string, planId: string, proposal: PlanProposal): Promise<void> {
    try {
      const check = await this.check(proposal);
      if (!check.indexReady) return;
      const record = this.options.store.read(cardId);
      const current = cardPlan(record);
      if (current?.id !== planId || current.status !== 'pending') return;
      this.options.store.write(cardId, withPlan(record, planId, { parts: check.parts, links: check.links, indexReady: true }));
      this.emit(cardId);
    } catch (error) {
      console.error(`board: could not check the plan of card ${cardId} again: ${String(error)}`);
    }
  }

  private emit(cardId: string): void {
    for (const listener of this.listeners) {
      try {
        listener(cardId);
      } catch (error) {
        console.error(`board: a control listener failed: ${String(error)}`);
      }
    }
  }
}
