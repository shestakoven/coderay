import { spawn } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import type { AccountHome } from '../accounts/account-homes';
import { opencodeEnv, opencodeUnder, type OpencodeCommand } from '../agent/opencode/command';
import { transcriptPath } from '../watchdog/recovery';
import { rolloutPath } from './context-use';

/** A conversation that could not be copied into another home; its message is said to the owner. */
export class CarryError extends Error {}

const NO_TRANSCRIPT = 'No transcript for this session.';
const PRIVATE_FILE_MODE = 0o600;
// A carry holds the card's other actions: an opencode that hangs gives up rather than keep the card stopped.
const OPENCODE_TIMEOUT_MS = 60_000;
const ROLLOUT_DAY = /^rollout-(\d{4})-(\d{2})-(\d{2})T/;

const isFile = (path: string): Promise<boolean> => stat(path).then((found) => found.isFile(), () => false);
const isDir = (path: string): Promise<boolean> => stat(path).then((found) => found.isDirectory(), () => false);

/** Copies claude's transcript of the session and its `<id>/` sidecars into the same project folder under `toDir`. */
export async function carryClaude(fromDir: string, toDir: string, launchCwd: string, sessionId: string): Promise<void> {
  const source = transcriptPath(join(fromDir, 'projects'), launchCwd, sessionId);
  if (!(await isFile(source))) throw new CarryError(NO_TRANSCRIPT);
  const target = join(toDir, 'projects', basename(dirname(source)));
  await mkdir(target, { recursive: true });
  const sidecars = join(dirname(source), sessionId);
  if (await isDir(sidecars)) await cp(sidecars, join(target, sessionId), { recursive: true, force: true });
  await copyFile(source, join(target, basename(source)));
}

/** Copies codex's rollout of the session into `sessions/YYYY/MM/DD` under `toHome`, the day its file name says. */
export async function carryCodex(fromHome: string, toHome: string, sessionId: string): Promise<void> {
  const source = await rolloutPath(fromHome, sessionId);
  if (source === null) throw new CarryError(NO_TRANSCRIPT);
  const name = basename(source);
  const day = ROLLOUT_DAY.exec(name);
  const folder = day === null ? relative(join(fromHome, 'sessions'), dirname(source)) : join(day[1]!, day[2]!, day[3]!);
  const target = join(toHome, 'sessions', folder);
  await mkdir(target, { recursive: true });
  await copyFile(source, join(target, name));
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
      else reject(new CarryError(lastLine(stderr) ?? (signal === null ? `opencode ${args[0]} exited with code ${code}.` : `opencode ${args[0]} did not finish.`)));
    });
  });
}

/** `opencode export` under `from` into a private file, then `opencode import` of it under `to`, both in `cwd`. */
export async function carryOpencode(command: OpencodeCommand, from: AccountHome, to: AccountHome, cwd: string, sessionId: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'coderay-carry-'));
  const file = join(dir, 'session.json');
  try {
    const handle = await open(file, 'wx', PRIVATE_FILE_MODE);
    try {
      await opencodeRun(command, from, cwd, ['export', sessionId], handle.fd);
    } finally {
      await handle.close();
    }
    await opencodeRun(command, to, cwd, ['import', file], 'ignore');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
