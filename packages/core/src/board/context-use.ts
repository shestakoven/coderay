import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isRecord, parseJson } from '../json';
import { DatabaseSync } from '../store/sqlite';

/** How much of the model's context window the session's last request took, in tokens. */
export interface ContextUse {
  used: number;
  window: number;
}

const CLAUDE_WINDOW = 200_000;
const CLAUDE_LONG_WINDOW = 1_000_000;
const OPENCODE_WINDOW = 200_000;
const CHUNK_BYTES = 64 * 1024;
// The last answer sits near the end of a transcript; one this far back is not worth reading the whole history for.
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const NEWLINE = 0x0a;

const tokens = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/** The last entry of a JSON-lines file that `pick` takes, read from the end in chunks; null when there is none or the file cannot be read. */
async function lastEntry<T>(path: string, hint: string, pick: (entry: unknown) => T | null): Promise<T | null> {
  let file;
  try {
    file = await open(path, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = await file.stat();
    let end = size;
    // The end of a line whose start is in the chunk before.
    let rest = Buffer.alloc(0);
    while (end > 0 && size - end < MAX_SCAN_BYTES) {
      const start = Math.max(0, end - CHUNK_BYTES);
      const chunk = Buffer.alloc(end - start);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, start);
      const data = Buffer.concat([chunk.subarray(0, bytesRead), rest]);
      end = start;
      const cut = start === 0 ? -1 : data.indexOf(NEWLINE);
      if (start > 0 && cut < 0) {
        rest = data;
        continue;
      }
      rest = data.subarray(0, Math.max(cut, 0));
      const lines = data.subarray(cut + 1).toString('utf8').split('\n');
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index]!;
        if (!line.includes(hint)) continue;
        const found = pick(parseJson(line));
        if (found !== null) return found;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    await file.close().catch(() => undefined);
  }
}

export function claudeWindow(model: string | null): number {
  return model?.includes('[1m]') ? CLAUDE_LONG_WINDOW : CLAUDE_WINDOW;
}

// A subagent's request and an interrupted turn's synthetic answer say nothing about the main conversation's context.
function claudeUsed(entry: unknown): number | null {
  if (!isRecord(entry) || entry.type !== 'assistant' || entry.isSidechain === true || !isRecord(entry.message)) return null;
  const { usage, model } = entry.message;
  if (model === '<synthetic>' || !isRecord(usage)) return null;
  const used = tokens(usage.input_tokens) + tokens(usage.cache_creation_input_tokens) + tokens(usage.cache_read_input_tokens);
  return used > 0 ? used : null;
}

export async function claudeContext(transcriptPath: string, model: string | null): Promise<ContextUse | null> {
  const used = await lastEntry(transcriptPath, '"assistant"', claudeUsed);
  if (used === null) return null;
  // The card's model may be the default alias: a request over 200k can only have run in a 1M window.
  return { used, window: used > CLAUDE_WINDOW ? CLAUDE_LONG_WINDOW : claudeWindow(model) };
}

function codexUse(entry: unknown): ContextUse | null {
  if (!isRecord(entry) || entry.type !== 'event_msg' || !isRecord(entry.payload) || entry.payload.type !== 'token_count') return null;
  const { info } = entry.payload;
  if (!isRecord(info) || !isRecord(info.last_token_usage)) return null;
  const used = tokens(info.last_token_usage.total_tokens);
  const window = tokens(info.model_context_window);
  return used > 0 && window > 0 ? { used, window } : null;
}

export function codexContext(rolloutPath: string): Promise<ContextUse | null> {
  return lastEntry(rolloutPath, 'token_count', codexUse);
}

// A message still being written has no tokens yet.
function opencodeUsed(entry: unknown): number | null {
  if (!isRecord(entry) || entry.role !== 'assistant' || !isRecord(entry.tokens)) return null;
  const { total, input, cache } = entry.tokens;
  const used = tokens(total) || tokens(input) + (isRecord(cache) ? tokens(cache.read) : 0);
  return used > 0 ? used : null;
}

/** Read only and without waiting: a db another process holds busy gives null rather than block. */
export function opencodeContext(dbPath: string, sessionId: string): ContextUse | null {
  let db: InstanceType<typeof DatabaseSync> | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC').iterate(sessionId);
    for (const row of rows) {
      const used = typeof row.data === 'string' ? opencodeUsed(parseJson(row.data)) : null;
      if (used === null) continue;
      // The window of a model with a larger one is not known here: unknown rather than over 100%.
      return used <= OPENCODE_WINDOW ? { used, window: OPENCODE_WINDOW } : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** claude names a project's folder after the directory it was started in, every character but letters and digits made a dash. */
export function transcriptPath(configDir: string, launchCwd: string, sessionId: string): string {
  return join(configDir, 'projects', launchCwd.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);
}

async function rollouts(dir: string, depth: number, name: string): Promise<{ path: string; at: number }[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(entries.map(async (entry) => {
    const path = join(dir, entry.name);
    if (depth < 3) return entry.isDirectory() ? rollouts(path, depth + 1, name) : [];
    if (!entry.isFile() || !entry.name.startsWith('rollout-') || !entry.name.endsWith(name)) return [];
    const at = await stat(path).then((found) => found.mtimeMs, () => null);
    return at === null ? [] : [{ path, at }];
  }));
  return found.flat();
}

/** The session's newest rollout under `sessions/YYYY/MM/DD`; null when there is none. */
export async function rolloutPath(codexHome: string, sessionId: string): Promise<string | null> {
  const found = await rollouts(join(codexHome, 'sessions'), 0, `-${sessionId}.jsonl`);
  return found.reduce<{ path: string; at: number } | null>((newest, next) => (newest === null || next.at > newest.at ? next : newest), null)?.path ?? null;
}
