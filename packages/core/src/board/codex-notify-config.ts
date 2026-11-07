import { readFileSync } from 'node:fs';

interface Scan {
  found: boolean;
  value: string[] | null;
}

const NOT_FOUND: Scan = { found: false, value: null };
const KEY = /notify[ \t]*=[ \t]*/y;

function skipBlank(text: string, from: number): number {
  let at = from;
  while (at < text.length) {
    if (text[at] === '#') while (at < text.length && text[at] !== '\n') at++;
    else if (/\s/.test(text[at] as string)) at++;
    else break;
  }
  return at;
}

// The end of the string starting at `from`, any TOML kind; -1 when it never closes.
function stringEnd(text: string, from: number): number {
  const quote = text[from] as string;
  const multi = text.startsWith(quote.repeat(3), from);
  const close = multi ? quote.repeat(3) : quote;
  for (let at = from + close.length; at < text.length; at++) {
    if (quote === '"' && text[at] === '\\') at++;
    else if (text.startsWith(close, at)) return at + close.length;
    else if (!multi && text[at] === '\n') return -1;
  }
  return -1;
}

// One single-line string, basic or literal; null for a multi-line one, an escape JSON lacks, or no string.
function readString(text: string, from: number): { value: string; next: number } | null {
  const quote = text[from];
  if ((quote !== '"' && quote !== "'") || text.startsWith((quote as string).repeat(3), from)) return null;
  const end = stringEnd(text, from);
  if (end < 0) return null;
  const body = text.slice(from, end);
  if (quote === "'") return { value: body.slice(1, -1), next: end };
  try {
    return { value: JSON.parse(body) as string, next: end };
  } catch {
    return null;
  }
}

// A trailing comma is TOML.
function readStringArray(text: string, from: number): string[] | null {
  if (text[from] !== '[') return null;
  const items: string[] = [];
  let at = from + 1;
  for (;;) {
    at = skipBlank(text, at);
    if (text[at] === ']') return items.length === 0 ? null : items;
    const item = readString(text, at);
    if (item === null) return null;
    items.push(item.value);
    at = skipBlank(text, item.next);
    if (text[at] === ',') at++;
    else if (text[at] !== ']') return null;
  }
}

function scanNotify(toml: string): Scan {
  const onOwnLine = (at: number): boolean => toml.slice(toml.lastIndexOf('\n', at - 1) + 1, at).trim() === '';
  let depth = 0;
  let at = 0;
  while (at < toml.length) {
    const char = toml[at] as string;
    if (char === '#') {
      while (at < toml.length && toml[at] !== '\n') at++;
    } else if (char === '"' || char === "'") {
      const end = stringEnd(toml, at);
      if (end < 0) return NOT_FOUND;
      at = end;
    } else if (char === '[' || char === '{') {
      // A table header on its own line ends the top level, where codex reads `notify`.
      if (depth === 0 && onOwnLine(at)) return NOT_FOUND;
      depth++;
      at++;
    } else if (char === ']' || char === '}') {
      depth = Math.max(0, depth - 1);
      at++;
    } else if (char === 'n' && depth === 0 && onOwnLine(at) && (KEY.lastIndex = at, KEY.test(toml))) {
      return { found: true, value: readStringArray(toml, KEY.lastIndex) };
    } else {
      at++;
    }
  }
  return NOT_FOUND;
}

/** The command of the top-level `notify` key of a codex config.toml; null when there is none or it is not an array of plain strings. */
export function readNotify(configToml: string): string[] | null {
  return scanNotify(configToml).value;
}

/** The notify command in the config file at `path`, for a board card's hook to run after its own post; a notify that cannot be read is left out and logged. */
export function ownerNotify(path: string): string[] | null {
  let toml: string;
  try {
    toml = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const { found, value } = scanNotify(toml);
  if (found && value === null) console.error(`board: the notify command in ${path} could not be read, so it will not run after the board's own`);
  return value;
}
