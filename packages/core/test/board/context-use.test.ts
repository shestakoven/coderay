import { appendFileSync, existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { claudeContext, claudeWindow, codexContext, opencodeContext, rolloutPath, transcriptPath } from '../../src/board/context-use';
import { DatabaseSync } from '../../src/store/sqlite';
import { tempDir } from '../helpers';

function put(path: string, lines: unknown[]): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  return path;
}

describe('claude context', () => {
  let counter = 0;
  const assistant = (usage: Record<string, number>, isSidechain = false) => ({
    type: 'assistant', isSidechain, message: { id: `msg_${(counter += 1)}`, role: 'assistant', model: 'claude-sonnet-5-5', usage },
  });

  it('from the last assistant usage', async () => {
    const path = put(join(tempDir('ctx-claude-'), 'abc.jsonl'), [
      { type: 'user', isSidechain: false, message: { role: 'user', content: 'hi' } },
      assistant({ input_tokens: 10, cache_creation_input_tokens: 1_000, cache_read_input_tokens: 5_000, output_tokens: 300 }),
      { type: 'user', isSidechain: false, message: { role: 'user', content: 'again' } },
      assistant({ input_tokens: 20, cache_creation_input_tokens: 2_000, cache_read_input_tokens: 40_000, output_tokens: 50 }),
      assistant({ input_tokens: 1, cache_creation_input_tokens: 90_000, cache_read_input_tokens: 90_000, output_tokens: 9 }, true),
      { type: 'assistant', isSidechain: false, message: { id: 'msg_synthetic', role: 'assistant', model: '<synthetic>', usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
      { type: 'permission-mode', permissionMode: 'default' },
    ]);
    appendFileSync(path, '{"type":"assistant","isSidechain":false,"message":{"usage":{"input_tokens":9');
    expect(await claudeContext(path, 'claude-sonnet-5-5')).toEqual({ used: 42_020, window: 200_000 });
    expect(await claudeContext(path, null)).toEqual({ used: 42_020, window: 200_000 });
    expect(await claudeContext(path, 'claude-sonnet-5-5[1m]')).toEqual({ used: 42_020, window: 1_000_000 });
    expect([claudeWindow(null), claudeWindow('haiku'), claudeWindow('opus[1m]')]).toEqual([200_000, 200_000, 1_000_000]);
  });

  it('over 200k can only be a 1M window, whatever the card says', async () => {
    const path = put(join(tempDir('ctx-claude-'), 'abc.jsonl'), [assistant({ input_tokens: 5, cache_creation_input_tokens: 10_000, cache_read_input_tokens: 240_000 })]);
    expect(await claudeContext(path, 'sonnet')).toEqual({ used: 250_005, window: 1_000_000 });
  });

  it('is found at the end of a transcript far longer than what is read at once', async () => {
    const dir = tempDir('ctx-claude-');
    const filler = (index: number) => ({ type: 'user', isSidechain: false, message: { role: 'user', content: `${index} ${'x'.repeat(20_000)}` } });
    const far = put(join(dir, 'far.jsonl'), [
      assistant({ input_tokens: 20, cache_creation_input_tokens: 2_000, cache_read_input_tokens: 40_000 }),
      ...Array.from({ length: 12 }, (_, index) => filler(index)),
    ]);
    const wide = put(join(dir, 'wide.jsonl'), [
      filler(0),
      { ...assistant({ input_tokens: 30, cache_creation_input_tokens: 3_000, cache_read_input_tokens: 60_000 }), note: 'y'.repeat(150_000) },
    ]);
    expect([await claudeContext(far, null), await claudeContext(wide, null)]).toEqual([{ used: 42_020, window: 200_000 }, { used: 63_030, window: 200_000 }]);
  });
});

describe('codex context', () => {
  const usage = (total: number) => ({ input_tokens: total, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: total });
  const tokenCount = (last: number, total: number) => ({
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: usage(total), last_token_usage: usage(last), model_context_window: 258_400 }, rate_limits: null },
  });

  it('from the last token_count', async () => {
    const path = put(join(tempDir('ctx-codex-'), 'rollout-2026-11-06T10-00-00-abc.jsonl'), [
      { type: 'session_meta', payload: { id: 'abc' } },
      { type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: null } },
      tokenCount(12_000, 30_000),
      { type: 'event_msg', payload: { type: 'agent_message', message: 'done' } },
      tokenCount(41_000, 90_000),
      { type: 'event_msg', payload: { type: 'task_complete' } },
      { type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: null } },
    ]);
    expect(await codexContext(path)).toEqual({ used: 41_000, window: 258_400 });
  });
});

describe('rolloutPath', () => {
  it('finds the newest rollout of the session', async () => {
    const home = tempDir('ctx-codex-home-');
    const older = put(join(home, 'sessions', '2026', '11', '05', 'rollout-2026-11-05T10-00-00-abc.jsonl'), []);
    const newer = put(join(home, 'sessions', '2026', '11', '06', 'rollout-2026-11-06T09-30-00-abc.jsonl'), []);
    put(join(home, 'sessions', '2026', '11', '06', 'rollout-2026-11-06T11-00-00-other.jsonl'), []);
    utimesSync(older, new Date('2026-11-05T10:00:00Z'), new Date('2026-11-05T10:00:00Z'));
    utimesSync(newer, new Date('2026-11-06T09:30:00Z'), new Date('2026-11-06T09:30:00Z'));

    expect(await rolloutPath(home, 'abc')).toBe(newer);
    expect(await rolloutPath(home, 'nope')).toBeNull();
    expect(await rolloutPath(join(home, 'missing'), 'abc')).toBeNull();
  });
});

const MESSAGE_TABLE = 'CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)';

function opencodeDb(path: string, rows: [session: string, id: string, at: number, data: object][]): string {
  const db = new DatabaseSync(path);
  db.exec(MESSAGE_TABLE);
  const insert = db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)');
  for (const [session, id, at, data] of rows) insert.run(id, session, at, at, JSON.stringify(data));
  db.close();
  return path;
}

describe('opencode context', () => {
  const user = { role: 'user' };
  const assistant = (tokens: object) => ({ role: 'assistant', modelID: 'nemotron', providerID: 'opencode', tokens });

  it("from the session's last assistant message", () => {
    const path = opencodeDb(join(tempDir('ctx-opencode-'), 'opencode.db'), [
      ['s1', 'm1', 1, user],
      ['s1', 'm2', 2, assistant({ total: 10_000, input: 500, output: 100, reasoning: 0, cache: { read: 9_000, write: 400 } })],
      ['s1', 'm3', 3, user],
      ['s1', 'm4', 4, assistant({ total: 50_000, input: 1_000, output: 300, reasoning: 0, cache: { read: 40_000, write: 8_700 } })],
      ['s1', 'm5', 5, user],
      ['s1', 'm5b', 6, assistant({ total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })],
      ['s4', 'm8', 8, assistant({ total: 250_000, input: 1, output: 1, reasoning: 0, cache: { read: 1, write: 1 } })],
      ['s2', 'm6', 6, assistant({ input: 1_000, output: 400, reasoning: 0, cache: { read: 4_000, write: 250 } })],
      ['s3', 'm7', 7, assistant({ total: 190_000, input: 1, output: 1, reasoning: 0, cache: { read: 1, write: 1 } })],
    ]);
    expect(opencodeContext(path, 's1')).toEqual({ used: 50_000, window: 200_000 });
    expect(opencodeContext(path, 's2')).toEqual({ used: 5_000, window: 200_000 });
    // The window of a model with a larger one is not known: not shown rather than over 100%.
    expect(opencodeContext(path, 's4')).toBeNull();
  });

  it('is not waited for when another process holds the db', () => {
    const path = opencodeDb(join(tempDir('ctx-opencode-'), 'opencode.db'), [['s1', 'm1', 1, assistant({ total: 10_000 })]]);
    const writer = new DatabaseSync(path);
    writer.exec('BEGIN EXCLUSIVE');
    onTestFinished(() => {
      writer.exec('ROLLBACK');
      writer.close();
    });
    const started = performance.now();
    expect(opencodeContext(path, 's1')).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('unknown context', () => {
  it("is null for a source that is missing, empty or not the engine's, and a read never creates the file", async () => {
    const dir = tempDir('ctx-unknown-');
    const userOnly = put(join(dir, 'user-only.jsonl'), [{ type: 'user', isSidechain: false, message: { role: 'user', content: 'hi' } }]);
    const noUsage = put(join(dir, 'rollout-2026-11-06T10-00-00-x.jsonl'), [
      { type: 'session_meta', payload: { id: 'x' } }, { type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: null } },
    ]);
    expect([await claudeContext(join(dir, 'missing.jsonl'), null), await claudeContext(userOnly, null)]).toEqual([null, null]);
    expect([await codexContext(join(dir, 'missing.jsonl')), await codexContext(noUsage)]).toEqual([null, null]);

    const missingDb = join(dir, 'missing.db');
    const garbage = join(dir, 'garbage.db');
    writeFileSync(garbage, 'not a database');
    const noAssistant = opencodeDb(join(dir, 'user-only.db'), [['s1', 'm1', 1, { role: 'user' }]]);
    expect([opencodeContext(missingDb, 's1'), opencodeContext(garbage, 's1'), opencodeContext(noAssistant, 's1'), opencodeContext(noAssistant, 'nope')]).toEqual([null, null, null, null]);
    expect(existsSync(missingDb)).toBe(false);
  });
});

describe('transcriptPath', () => {
  it('slugs the launch cwd', () => {
    expect(transcriptPath('/cfg/claude', '/Users/evgeny/code/pet/IDE/.worktrees/session-board', 'abc-123')).toBe(
      '/cfg/claude/projects/-Users-evgeny-code-pet-IDE--worktrees-session-board/abc-123.jsonl',
    );
    expect(transcriptPath('/cfg/claude', '/tmp/my proj_v1.2-x', 'abc-123')).toBe('/cfg/claude/projects/-tmp-my-proj-v1-2-x/abc-123.jsonl');
  });
});
