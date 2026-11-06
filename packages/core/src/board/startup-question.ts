import type { EngineId } from '@ide/protocol';

// CSI; OSC, DCS, SOS, PM and APC strings ended by BEL or ST; any other ESC sequence (ESC 7, ESC =, ESC ( B).
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[0-~])/g;
const OPEN_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*|[\]PX^_][^\x07\x1b]*\x1b?|[ -/]*)$/;
// Cursor forward, to a column and to a position: TUIs move over blank cells instead of printing spaces.
const CURSOR_MOVES = /\x1b\[[\d;]*[CGH]/g;
const MAX_OPEN_ESCAPE = 1024;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f]/g;
const TAIL_CHARS = 400;
// A crash prints its error above a stack trace, so the exit reads further back than a question does.
const EXIT_CHARS = 4096;
const MAX_FAILURE = 200;

export function stripAnsi(data: string): string {
  return data.replace(ESCAPES, '');
}

/** What each CLI shows while it waits on the owner before its first prompt: a trust, consent or sign-in screen. */
export const STARTUP_QUESTIONS: Record<EngineId, readonly string[]> = {
  claude: ['Do you trust', 'I trust this folder', 'Yes, I accept', 'Not logged in'],
  codex: ['Sign in', 'Log in', 'Trust this folder?', 'Run without daemon', 'Skip until next version'],
  opencode: ['Connect a provider'],
};

// A cursor move reads as one space and a phrase can wrap onto the next line.
const flatten = (text: string): string => text.replace(/\s+/g, ' ');

export function asksAtStartup(engine: EngineId, tail: string): boolean {
  const screen = flatten(tail);
  return STARTUP_QUESTIONS[engine].some((phrase) => screen.includes(flatten(phrase)));
}

/** The line a CLI that died at launch is best explained by: its last error line, else its last line; null when it printed nothing. */
export function failureLine(tail: string): string | null {
  const lines = tail.split(/[\r\n]+/).map((line) => line.replace(CONTROLS, '').trim()).filter((line) => line !== '');
  const line = lines.findLast((text) => /^error\b/i.test(text)) ?? lines.at(-1);
  if (line === undefined) return null;
  return line.length <= MAX_FAILURE ? line : `${line.slice(0, MAX_FAILURE - 1)}…`;
}

/** The last characters a terminal showed: cursor moves as a space, other escape sequences removed. */
export class ScreenTail {
  private shown = '';
  // An escape sequence the last chunk ended in the middle of; the next chunk completes it.
  private open = '';

  /** The screen a startup question is read from. */
  get text(): string {
    return this.shown.slice(-TAIL_CHARS);
  }

  /** The longer stretch a launch that died is explained from. */
  get exitText(): string {
    return this.shown;
  }

  push(data: string): void {
    const raw = this.open + data;
    const cut = OPEN_ESCAPE.exec(raw);
    const held = cut !== null && cut[0].length <= MAX_OPEN_ESCAPE ? cut : null;
    this.open = held === null ? '' : held[0];
    const done = held === null ? raw : raw.slice(0, held.index);
    this.shown = (this.shown + stripAnsi(done.replace(CURSOR_MOVES, ' '))).slice(-EXIT_CHARS);
  }
}
