import { readFileSync, renameSync } from 'node:fs';
import type { CardPlanView, CardReviewView } from '@ide/protocol';
import { isRecord, parseJson } from '../json';
import { writeFileNoFollow } from '../mcp/config';
import type { Fingerprint } from './dirty-fingerprint';
import type { PlanCheckInput, PlanPartInput } from './plan-check';
import type { Workdir } from './workdir';

/** Where a span of a card's work starts in one workdir: its head and the files already dirty then, root-relative, null for a deleted one. */
export interface SpanBase {
  workdir: string;
  head: string | null;
  dirty: Record<string, string | null>;
  at: number;
}

/** What the agent proposed and where it worked then: a pending plan is checked again from it. */
export interface PlanProposal {
  parts: PlanPartInput[];
  links: PlanCheckInput['links'];
  workdir: Workdir;
}

/** What the card's latest review was counted against: its span bases, and the workdir each changed file of it was counted in. */
export interface ReviewBase {
  reviewId: string;
  spans: Record<string, SpanBase>;
  counted: Record<string, string>;
}

export interface CardControlRecord {
  plans: CardPlanView[];
  review: CardReviewView | null;
  reviewBase?: ReviewBase;
  /** Keyed by workdir top; kept until the review is accepted. */
  spans: Record<string, SpanBase>;
  fingerprint: Fingerprint | null;
  /** Keyed by plan id; only the pending plan's. */
  proposals?: Record<string, PlanProposal>;
  /** Plans up to this revision belong to an earlier conversation of the card. */
  earlierThrough?: number;
}

type Cards = Record<string, CardControlRecord>;

const FILE_VERSION = 1;
const PRIVATE_FILE_MODE = 0o600;

const emptyRecord = (): CardControlRecord => ({ plans: [], review: null, spans: {}, fingerprint: null });

const isControlRecord = (value: unknown): value is CardControlRecord =>
  isRecord(value) && Array.isArray(value.plans) && (value.review === null || isRecord(value.review)) && isRecord(value.spans)
  && (value.fingerprint === null || isRecord(value.fingerprint));

function parseCards(value: unknown): Cards | null {
  if (!isRecord(value) || value.version !== FILE_VERSION || !isRecord(value.cards)) return null;
  return Object.values(value.cards).every(isControlRecord) ? (value.cards as Cards) : null;
}

export class CardControlStore {
  private readonly path: string;
  private cards: Cards | null = null;

  constructor(options: { path: string }) {
    this.path = options.path;
  }

  read(cardId: string): CardControlRecord {
    const cards = this.load();
    return Object.hasOwn(cards, cardId) ? structuredClone(cards[cardId]!) : emptyRecord();
  }

  write(cardId: string, record: CardControlRecord): void {
    this.save({ ...this.load(), [cardId]: structuredClone(record) });
  }

  remove(cardId: string): void {
    const rest = { ...this.load() };
    if (!Object.hasOwn(rest, cardId)) return;
    delete rest[cardId];
    this.save(rest);
  }

  all(): Cards {
    return structuredClone(this.load());
  }

  // The only writer is this core: the file is read once and kept in memory.
  private load(): Cards {
    this.cards ??= this.readFile();
    return this.cards;
  }

  private readFile(): Cards {
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return {};
    }
    const cards = parseCards(parseJson(text));
    if (cards !== null) return cards;
    renameSync(this.path, `${this.path}.broken`);
    return {};
  }

  private save(cards: Cards): void {
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileNoFollow(temp, `${JSON.stringify({ version: FILE_VERSION, cards })}\n`, PRIVATE_FILE_MODE);
    renameSync(temp, this.path);
    this.cards = cards;
  }
}
