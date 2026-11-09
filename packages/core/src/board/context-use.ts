import { access, open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord, parseJson } from '../json';
import { DatabaseSync } from '../store/sqlite';

/** How much of the model's context window the session's last request took, in tokens. */
export interface ContextUse {
  used: number;
  /** null when the model's window is not known: the tokens are shown without a percent. */
  window: number | null;
  /** The model id the window was looked up for, set only when `window` is null and an id is known. */
  model?: string;
}

const CLAUDE_WINDOW = 200_000;
const CLAUDE_LONG_WINDOW = 1_000_000;
// Above this, an opencode model the cache does not name is no longer read: it ran in a window larger than anything assumed here.
const OPENCODE_UNNAMED_LIMIT = 200_000;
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

// Official ids and windows: https://code.claude.com/docs/en/model-config and https://platform.claude.com/docs/en/build-with-claude/context-windows
const NATIVE_LONG = new Set([
  'claude-fable-5-1', 'claude-fable-5', 'claude-mythos-5-1', 'claude-mythos-5', 'claude-mythos-preview', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7',
  'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-haiku-5-5',
]);
// 1M only behind `[1m]`; `opus` and `sonnet` mean nothing without it, since the alias resolves to a different version per provider.
const LONG_WITH_SUFFIX = new Set(['claude-opus-4-6', 'claude-sonnet-4-6', 'opus', 'sonnet']);
const SHORT = new Set([
  'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-4-5-20251101', 'claude-opus-4-5', 'claude-sonnet-4-5-20250929', 'claude-sonnet-4-5', 'claude-haiku-4-5-20251001', 'claude-haiku-4-5',
  'claude-opus-4-1-20250805', 'claude-opus-4-20250514', 'claude-sonnet-4-20250514', 'claude-3-7-sonnet-20250219', 'claude-3-5-haiku-20241022', 'claude-3-haiku-20240307',
]);
const LONG_MARKER = '1m';
const VENDOR_PREFIX = /^(?:claude:|[a-z0-9._-]+\/)/;
const MARKER = /\[([^\]]*)\]$/;
const DATED = /-\d{8}$/;

function windowOf(id: string, long: boolean): number | null {
  if (NATIVE_LONG.has(id)) return CLAUDE_LONG_WINDOW;
  if (long) return LONG_WITH_SUFFIX.has(id) ? CLAUDE_LONG_WINDOW : null;
  return SHORT.has(id) ? CLAUDE_WINDOW : null;
}

/** The window the docs give this model id, whatever its case, provider prefix, bracket marker or dated suffix; null for an alias, an id they do not list, or no model. */
export function claudeWindow(model: string | null): number | null {
  if (model === null) return null;
  let id = model.trim().toLowerCase().replace(VENDOR_PREFIX, '');
  const marker = MARKER.exec(id);
  if (marker !== null) id = id.slice(0, marker.index);
  const long = marker?.[1] === LONG_MARKER;
  return windowOf(id, long) ?? (DATED.test(id) ? windowOf(id.replace(DATED, ''), long) : null);
}

const requestTokens = (usage: Record<string, unknown>): number => tokens(usage.input_tokens) + tokens(usage.cache_creation_input_tokens) + tokens(usage.cache_read_input_tokens);

// An answer that ran several requests reports their sum at the top and each one under `iterations`: only the last request holds the context now.
function lastRequest(usage: Record<string, unknown>): Record<string, unknown> {
  const iterations: unknown[] = Array.isArray(usage.iterations) ? usage.iterations : [];
  const requests = iterations.filter((one): one is Record<string, unknown> => isRecord(one) && (one.type === undefined || one.type === 'message') && requestTokens(one) > 0);
  return requests.at(-1) ?? usage;
}

// A subagent's request and an interrupted turn's synthetic answer say nothing about the main conversation's context.
function claudeUsed(entry: unknown): { used: number; model: string | null } | null {
  if (!isRecord(entry) || entry.type !== 'assistant' || entry.isSidechain === true || !isRecord(entry.message)) return null;
  const { usage, model } = entry.message;
  if (model === '<synthetic>' || !isRecord(usage)) return null;
  const used = requestTokens(lastRequest(usage));
  return used > 0 ? { used, model: typeof model === 'string' && model !== '' ? model : null } : null;
}

/** The card's own model sets the window when it names a known one; otherwise the model the transcript's last answer names does. */
export async function claudeContext(transcriptPath: string, cardModel: string | null): Promise<ContextUse | null> {
  const last = await lastEntry(transcriptPath, '"assistant"', claudeUsed);
  if (last === null) return null;
  const { used } = last;
  // A request over 200k can only have run in a 1M window, whatever model is named.
  if (used > CLAUDE_WINDOW) return { used, window: CLAUDE_LONG_WINDOW };
  const window = claudeWindow(cardModel) ?? claudeWindow(last.model);
  if (window !== null) return { used, window };
  const model = last.model ?? cardModel;
  return model === null ? { used, window: null } : { used, window: null, model };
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

interface OpencodeReply { used: number; model: string | null }

const modelKey = (provider: string, model: string): string => `${provider}\n${model}`;

// A message still being written has no tokens yet.
function opencodeReply(entry: unknown): OpencodeReply | null {
  if (!isRecord(entry) || entry.role !== 'assistant' || !isRecord(entry.tokens)) return null;
  const { total, input, cache } = entry.tokens;
  const used = tokens(total) || tokens(input) + (isRecord(cache) ? tokens(cache.read) : 0);
  const model = typeof entry.providerID === 'string' && typeof entry.modelID === 'string' ? modelKey(entry.providerID, entry.modelID) : null;
  return used > 0 ? { used, model } : null;
}

// The catalog runs to megabytes: each file's context limits are parsed once per modification time.
const catalogs = new Map<string, { mtimeMs: number; limits: ReadonlyMap<string, number> }>();

function contextLimits(catalog: unknown): Map<string, number> {
  const limits = new Map<string, number>();
  if (!isRecord(catalog)) return limits;
  for (const [provider, entry] of Object.entries(catalog)) {
    if (!isRecord(entry) || !isRecord(entry.models)) continue;
    for (const [model, info] of Object.entries(entry.models)) {
      const limit = isRecord(info) && isRecord(info.limit) ? tokens(info.limit.context) : 0;
      if (limit > 0) limits.set(modelKey(provider, model), limit);
    }
  }
  return limits;
}

async function modelWindow(modelsPath: string, model: string | null): Promise<number | null> {
  if (model === null) return null;
  try {
    const { mtimeMs } = await stat(modelsPath);
    let cached = catalogs.get(modelsPath);
    if (cached?.mtimeMs !== mtimeMs) {
      cached = { mtimeMs, limits: contextLimits(parseJson(await readFile(modelsPath, 'utf8'))) };
      catalogs.set(modelsPath, cached);
    }
    return cached.limits.get(model) ?? null;
  } catch {
    return null;
  }
}

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

// A WAL database read without its -wal and -shm makes sqlite create both next to the owner's db; with neither there no
// writer is running, so the file is read as unchanging. Any other db is opened read-only and keeps its locks.
async function opencodeDb(dbPath: string): Promise<InstanceType<typeof DatabaseSync> | null> {
  const file = await open(dbPath, 'r').catch(() => null);
  if (file === null) return null;
  const header = Buffer.alloc(20);
  try {
    await file.read(header, 0, header.length, 0);
  } finally {
    await file.close().catch(() => undefined);
  }
  const wal = header[18] === 2;
  if (!wal || ((await exists(`${dbPath}-wal`)) && (await exists(`${dbPath}-shm`)))) return new DatabaseSync(dbPath, { readOnly: true });
  const url = pathToFileURL(dbPath);
  url.searchParams.set('immutable', '1');
  return new DatabaseSync(url, { readOnly: true });
}

/**
 * The session's last answer over its model's context limit in opencode's models cache (no limit when the cache does not name the model).
 * Read only and without waiting: a db another process holds busy gives null rather than block.
 */
export async function opencodeContext(dbPath: string, sessionId: string, modelsPath: string): Promise<ContextUse | null> {
  let reply: OpencodeReply | null = null;
  let db: InstanceType<typeof DatabaseSync> | null = null;
  try {
    db = await opencodeDb(dbPath);
    if (db === null) return null;
    const rows = db.prepare('SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC').iterate(sessionId);
    for (const row of rows) {
      reply = typeof row.data === 'string' ? opencodeReply(parseJson(row.data)) : null;
      if (reply !== null) break;
    }
  } catch {
    return null;
  } finally {
    db?.close();
  }
  if (reply === null) return null;
  const window = await modelWindow(modelsPath, reply.model);
  // Over the window, the window is not the one the model ran with: unknown rather than over 100%.
  return reply.used <= (window ?? OPENCODE_UNNAMED_LIMIT) ? { used: reply.used, window } : null;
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
