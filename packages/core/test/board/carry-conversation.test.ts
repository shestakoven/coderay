import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { accountHome, SYSTEM_HOME } from '../../src/accounts/account-homes';
import type { OpencodeCommand } from '../../src/agent/opencode/command';
import { carryClaude, carryCodex, carryOpencode, CarryError } from '../../src/board/carry-conversation';
import { tempDir } from '../helpers';

const SESSION = '7c1d2e3f-0000-4000-8000-000000000001';
const OTHER = '7c1d2e3f-0000-4000-8000-000000000002';
// claude names a project's folder after the directory it started in, every character but letters and digits made a dash.
const CWD = '/work/my.project';
const SLUG = '-work-my-project';

function put(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((entry) => statSync(join(dir, entry)).isFile()).sort();

const failureOf = (run: Promise<void>): Promise<unknown> => run.then(() => null, (error: unknown) => error);

const NEWER = 'This account has a newer copy of the conversation.';

// A carry refuses a target that is not an earlier part of the source, and writes through a temp file: with no room beside the old copy, the old copy stays.
async function carryGuardsTarget(carry: () => Promise<void>, target: string, whole: string): Promise<void> {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, 'a newer conversation\n');
  const refused = await failureOf(carry());
  expect(refused).toBeInstanceOf(CarryError);
  expect((refused as Error).message).toBe(NEWER);
  expect(readFileSync(target, 'utf8')).toBe('a newer conversation\n');

  const older = whole.slice(0, whole.indexOf('\n') + 1);
  writeFileSync(target, older);
  chmodSync(dirname(target), 0o555);
  try {
    expect(await failureOf(carry())).not.toBeNull();
    expect(readFileSync(target, 'utf8')).toBe(older);
  } finally {
    chmodSync(dirname(target), 0o755);
  }
  await carry();
  expect(readFileSync(target, 'utf8')).toBe(whole);
  expect(readdirSync(dirname(target))).toEqual([basename(target)]);
}

describe('carryClaude', () => {
  it("copies the transcript and its sidecars into the new home's slug dir", async () => {
    const from = tempDir('ide-carry-from-');
    const to = tempDir('ide-carry-to-');
    const project = `projects/${SLUG}`;
    put(from, {
      [`${project}/${SESSION}.jsonl`]: '{"type":"user"}\n{"type":"assistant"}\n',
      [`${project}/${SESSION}/subagents/agent-1.jsonl`]: 'sub\n',
      [`${project}/${SESSION}/tool-results/out.txt`]: 'result\n',
      [`${project}/${OTHER}.jsonl`]: 'another conversation\n',
    });

    await carryClaude(from, to, CWD, SESSION);

    expect(filesUnder(to)).toEqual([`${project}/${SESSION}.jsonl`, `${project}/${SESSION}/subagents/agent-1.jsonl`, `${project}/${SESSION}/tool-results/out.txt`]);
    expect(readFileSync(join(to, project, `${SESSION}.jsonl`), 'utf8')).toBe('{"type":"user"}\n{"type":"assistant"}\n');
    expect(readFileSync(join(to, project, SESSION, 'tool-results', 'out.txt'), 'utf8')).toBe('result\n');
    expect(filesUnder(from)).toHaveLength(4);
  });

  it('fails readably without a transcript', async () => {
    const from = tempDir('ide-carry-from-');
    const to = tempDir('ide-carry-to-');
    put(from, { [`projects/${SLUG}/${OTHER}.jsonl`]: 'another conversation\n' });

    const failure = await failureOf(carryClaude(from, to, CWD, SESSION));

    expect(failure).toBeInstanceOf(CarryError);
    expect((failure as Error).message).toBe('No transcript for this session.');
    expect(existsSync(join(to, 'projects'))).toBe(false);
  });
  it('never overwrites a newer copy, and a copy cut off part-way leaves the old one', async () => {
    const from = tempDir('ide-carry-from-');
    const to = tempDir('ide-carry-to-');
    const whole = '{"type":"user"}\n{"type":"assistant"}\n';
    put(from, { [`projects/${SLUG}/${SESSION}.jsonl`]: whole });

    await carryGuardsTarget(() => carryClaude(from, to, CWD, SESSION), join(to, 'projects', SLUG, `${SESSION}.jsonl`), whole);
  });
});

describe('carryCodex', () => {
  it('puts the rollout into its date folder', async () => {
    const from = tempDir('ide-carry-from-');
    const to = tempDir('ide-carry-to-');
    const name = `rollout-2026-11-05T23-59-58-${SESSION}.jsonl`;
    // Filed under another day than its name says: the destination follows the name.
    put(from, {
      [`sessions/2026/11/06/${name}`]: '{"type":"session_meta"}\n',
      [`sessions/2026/11/05/rollout-2026-11-05T10-00-00-${OTHER}.jsonl`]: 'another conversation\n',
    });

    await carryCodex(from, to, SESSION);

    expect(filesUnder(to)).toEqual([`sessions/2026/11/05/${name}`]);
    expect(readFileSync(join(to, 'sessions', '2026', '11', '05', name), 'utf8')).toBe('{"type":"session_meta"}\n');
    expect(filesUnder(from)).toHaveLength(2);
  });

  it('never overwrites a newer copy, and a copy cut off part-way leaves the old one', async () => {
    const from = tempDir('ide-carry-from-');
    const to = tempDir('ide-carry-to-');
    const name = `rollout-2026-11-05T23-59-58-${SESSION}.jsonl`;
    const whole = '{"type":"session_meta"}\n{"type":"event_msg"}\n';
    put(from, { [`sessions/2026/11/05/${name}`]: whole });

    await carryGuardsTarget(() => carryCodex(from, to, SESSION), join(to, 'sessions', '2026', '11', '05', name), whole);
  });
});

describe('carryOpencode', () => {
  const EXPORT = '{"info":{"id":"ses_1"},"messages":[]}';

  // Stands in for `opencode`: records what it was run with, answers `export` on stdout, and reads the file `import` is given.
  function fakeOpencode(env: Record<string, string> = {}): { command: OpencodeCommand; records: () => Record<string, unknown>[] } {
    const dir = tempDir('ide-carry-opencode-');
    const script = join(dir, 'opencode.mjs');
    const record = join(dir, 'record.jsonl');
    writeFileSync(script, `
import { appendFileSync, readFileSync, statSync } from 'node:fs';
const [sub, arg] = process.argv.slice(2);
const entry = { argv: process.argv.slice(2), cwd: process.cwd(), data: process.env.XDG_DATA_HOME ?? null };
if (sub === 'import') Object.assign(entry, { content: readFileSync(arg, 'utf8'), mode: (statSync(arg).mode & 0o777).toString(8) });
appendFileSync(process.env.FAKE_RECORD, JSON.stringify(entry) + '\\n');
if (process.env.FAKE_KILL === sub) { process.stderr.write('warning: noise\\n'); process.kill(process.pid, 'SIGKILL'); }
if (process.env.FAKE_FAIL === sub) { process.stderr.write('warning: noise\\nSession not found\\n'); process.exit(1); }
if (sub === 'export') process.stdout.write(${JSON.stringify(EXPORT)});
`);
    return {
      command: { command: process.execPath, args: [script], env: { FAKE_RECORD: record, ...env } },
      records: () => (existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : []),
    };
  }

  function homes() {
    const owner = tempDir('ide-carry-owner-');
    vi.stubEnv('XDG_DATA_HOME', owner);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const toDir = tempDir('ide-carry-account-');
    return { owner, toDir, from: SYSTEM_HOME, to: accountHome('opencode', toDir), cwd: tempDir('ide-carry-cwd-') };
  }

  it('runs export then import under the right homes', async () => {
    const { owner, toDir, from, to, cwd } = homes();
    const fake = fakeOpencode();

    await carryOpencode(fake.command, from, to, cwd, SESSION);

    expect(fake.records()).toEqual([
      { argv: ['export', SESSION], cwd, data: owner },
      { argv: ['export', SESSION], cwd, data: join(toDir, 'data') },
      { argv: ['import', expect.any(String)], cwd, data: join(toDir, 'data'), content: EXPORT, mode: '600' },
    ]);
  });

  it('reports the last stderr line when opencode fails, and imports nothing', async () => {
    const { from, to, cwd } = homes();
    const fake = fakeOpencode({ FAKE_FAIL: 'export' });

    const failure = await failureOf(carryOpencode(fake.command, from, to, cwd, SESSION));

    expect(failure).toBeInstanceOf(CarryError);
    expect((failure as Error).message).toBe('Session not found');
    expect(fake.records().map((entry) => (entry.argv as string[])[0])).toEqual(['export']);
  });

  it('says it did not finish when opencode is cut off, not a warning it printed before', async () => {
    const { from, to, cwd } = homes();
    const fake = fakeOpencode({ FAKE_KILL: 'export' });

    const failure = await failureOf(carryOpencode(fake.command, from, to, cwd, SESSION));

    expect(failure).toBeInstanceOf(CarryError);
    expect((failure as Error).message).toContain('did not finish.');
    expect((failure as Error).message).not.toContain('warning: noise');
  });

  it('refuses a session id that is not a plain id before any path is built or opencode runs', async () => {
    const odd = 'ses.1';
    const from = tempDir('ide-carry-from-');
    const to = tempDir('ide-carry-to-');
    put(from, {
      [`projects/${SLUG}/${odd}.jsonl`]: '{}\n',
      [`sessions/2026/11/05/rollout-2026-11-05T10-00-00-${odd}.jsonl`]: '{}\n',
    });
    const { from: home, to: target, cwd } = homes();
    const fake = fakeOpencode();

    const failures = await Promise.all([carryClaude(from, to, CWD, odd), carryCodex(from, to, odd), carryOpencode(fake.command, home, target, cwd, odd)].map(failureOf));

    expect(failures.map((failure) => failure instanceof CarryError)).toEqual([true, true, true]);
    expect([existsSync(join(to, 'projects')), existsSync(join(to, 'sessions')), fake.records()]).toEqual([false, false, []]);
  });
});

describe('carryOpencode newer copy', () => {
  it('M9 refuses to import over a target that holds a newer copy', async () => {
    const owner = tempDir('ide-carry-owner-');
    vi.stubEnv('XDG_DATA_HOME', owner);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const toDir = tempDir('ide-carry-account-');
    const to = accountHome('opencode', toDir);
    const cwd = tempDir('ide-carry-cwd-');
    const dir = tempDir('ide-carry-opencode-');
    const script = join(dir, 'opencode.mjs');
    const record = join(dir, 'record.txt');
    const source = '{"info":{"id":"ses_1"},"messages":[]}';
    const newer = '{"info":{"id":"ses_1"},"messages":[{"id":"m1"}]}';
    writeFileSync(script, `import { appendFileSync } from 'node:fs'; appendFileSync(process.env.FAKE_RECORD, process.argv[2] + '\\n'); if (process.argv[2] === 'export') process.stdout.write(process.env.XDG_DATA_HOME === ${JSON.stringify(join(toDir, 'data'))} ? ${JSON.stringify(newer)} : ${JSON.stringify(source)});`);

    const refused = await failureOf(carryOpencode({ command: process.execPath, args: [script], env: { FAKE_RECORD: record } }, SYSTEM_HOME, to, cwd, SESSION));

    expect([refused instanceof CarryError ? refused.message : refused, readFileSync(record, 'utf8').split('\n').filter(Boolean).includes('import')]).toEqual([NEWER, false]);
  });
});

