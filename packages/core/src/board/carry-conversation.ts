import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import type { AccountHome } from '../accounts/account-homes';
import { opencodeEnv, opencodeUnder, type OpencodeCommand } from '../agent/opencode/command';
import { transcriptPath } from '../watchdog/recovery';
import { rolloutPath } from './context-use';

/** A conversation that could not be copied into another home; its message is said to the owner. */
export class CarryError extends Error {}

const NO_TRANSCRIPT = 'No transcript for this session.';
const NEWER_COPY = 'This account has a newer copy of the conversation.';
// The id becomes part of file names and opencode's arguments.
const SESSION_ID = /^[A-Za-z0-9_-]+$/;
const CHUNK_BYTES = 64 * 1024;
const PRIVATE_FILE_MODE = 0o600;
// A carry holds the card's other actions: an opencode that hangs gives up rather than keep the card stopped.
const OPENCODE_TIMEOUT_MS = 60_000;
const ROLLOUT_DAY = /^rollout-(\d{4})-(\d{2})-(\d{2})T/;

const isFile = (path: string): Promise<boolean> => stat(path).then((found) => found.isFile(), () => false);
const isDir = (path: string): Promise<boolean> => stat(path).then((found) => found.isDirectory(), () => false);

function plainId(sessionId: string): void {
  if (!SESSION_ID.test(sessionId)) throw new CarryError('That session id cannot be carried.');
}

// An earlier copy of the conversation is a byte prefix of the one being carried; anything else went on in that home.
async function isPrefix(target: string, source: string): Promise<boolean> {
  const [early, whole] = await Promise.all([open(target, 'r'), open(source, 'r')]);
  try {
    const [{ size }, { size: total }] = await Promise.all([early.stat(), whole.stat()]);
    if (size > total) return false;
    const a = Buffer.alloc(CHUNK_BYTES);
    const b = Buffer.alloc(CHUNK_BYTES);
    for (let at = 0; at < size; at += CHUNK_BYTES) {
      const length = Math.min(CHUNK_BYTES, size - at);
      await Promise.all([early.read(a, 0, length, at), whole.read(b, 0, length, at)]);
      if (!a.subarray(0, length).equals(b.subarray(0, length))) return false;
    }
    return true;
  } finally {
    await Promise.all([early.close(), whole.close()]);
  }
}

async function refuseNewer(target: string, source: string): Promise<void> {
  if ((await isFile(target)) && !(await isPrefix(target, source))) throw new CarryError(NEWER_COPY);
}

// Through a temp file beside the target: a copy cut off part-way leaves the old one.
async function copyOver(source: string, target: string): Promise<void> {
  const temp = join(dirname(target), `.${basename(target)}.${randomBytes(6).toString('hex')}.carry`);
  try {
    await copyFile(source, temp);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Copies claude's transcript of the session and its `<id>/` sidecars into the same project folder under `toDir`. */
export async function carryClaude(fromDir: string, toDir: string, launchCwd: string, sessionId: string): Promise<void> {
  plainId(sessionId);
  const source = transcriptPath(join(fromDir, 'projects'), launchCwd, sessionId);
  if (!(await isFile(source))) throw new CarryError(NO_TRANSCRIPT);
  const folder = join(toDir, 'projects', basename(dirname(source)));
  const target = join(folder, basename(source));
  await refuseNewer(target, source);
  await mkdir(folder, { recursive: true });
  const sidecars = join(dirname(source), sessionId);
  if (await isDir(sidecars)) await cp(sidecars, join(folder, sessionId), { recursive: true, force: true });
  await copyOver(source, target);
}

/** Copies codex's rollout of the session into `sessions/YYYY/MM/DD` under `toHome`, the day its file name says. */
export async function carryCodex(fromHome: string, toHome: string, sessionId: string): Promise<void> {
  plainId(sessionId);
  const source = await rolloutPath(fromHome, sessionId);
  if (source === null) throw new CarryError(NO_TRANSCRIPT);
  const name = basename(source);
  const day = ROLLOUT_DAY.exec(name);
  const folder = day === null ? relative(join(fromHome, 'sessions'), dirname(source)) : join(day[1]!, day[2]!, day[3]!);
  const target = join(toHome, 'sessions', folder, name);
  await refuseNewer(target, source);
  await mkdir(dirname(target), { recursive: true });
  await copyOver(source, target);
}

const lastLine = (text: string): string | null => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? null;

function opencodeRun(command: OpencodeCommand, home: AccountHome, cwd: string, args: string[], stdout: number | 'ignore'): Promise<void> {
  const under = opencodeUnder(command, home);
  return new Promise((resolve, reject) => {
    const child = spawn(under.command, [...under.args, ...args], { cwd, env: opencodeEnv(under), stdio: ['ignore', stdout, 'pipe'], timeout: OPENCODE_TIMEOUT_MS });
    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => reject(new CarryError(`Could not run opencode: ${error.message}`)));
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else if (signal !== null) reject(new CarryError(`opencode ${args[0]} did not finish.`));
      else reject(new CarryError(lastLine(stderr) ?? `opencode ${args[0]} exited with code ${code}.`));
    });
  });
}

const messageKey = (message: { info?: { id?: unknown }; id?: unknown } | null): string => String(message?.info?.id ?? message?.id ?? JSON.stringify(message));

function messageKeys(text: string): string[] | null {
  try {
    const { messages } = JSON.parse(text) as { messages?: unknown };
    return Array.isArray(messages) ? messages.map(messageKey) : [];
  } catch {
    return null;
  }
}

/** `opencode export` under `home` into `file`; false when that home holds no such session. */
async function exportTo(command: OpencodeCommand, home: AccountHome, cwd: string, sessionId: string, file: string): Promise<boolean> {
  const handle = await open(file, 'wx', PRIVATE_FILE_MODE);
  try {
    await opencodeRun(command, home, cwd, ['export', sessionId], handle.fd);
    return true;
  } catch (error) {
    if (error instanceof CarryError) return false;
    throw error;
  } finally {
    await handle.close();
  }
}

/** `opencode export` under `from` into a private file, then `opencode import` of it under `to`, both in `cwd`; refused when `to` holds a session that is not an earlier part of the source. */
export async function carryOpencode(command: OpencodeCommand, from: AccountHome, to: AccountHome, cwd: string, sessionId: string): Promise<void> {
  plainId(sessionId);
  const dir = await mkdtemp(join(tmpdir(), 'coderay-carry-'));
  const file = join(dir, 'session.json');
  try {
    const handle = await open(file, 'wx', PRIVATE_FILE_MODE);
    try {
      await opencodeRun(command, from, cwd, ['export', sessionId], handle.fd);
    } finally {
      await handle.close();
    }
    const held = join(dir, 'held.json');
    if (await exportTo(command, to, cwd, sessionId, held)) {
      const have = messageKeys(await readFile(held, 'utf8'));
      const want = messageKeys(await readFile(file, 'utf8'));
      if (have === null || want === null || have.length > want.length || have.some((key, at) => key !== want[at])) throw new CarryError(NEWER_COPY);
    }
    await opencodeRun(command, to, cwd, ['import', file], 'ignore');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
