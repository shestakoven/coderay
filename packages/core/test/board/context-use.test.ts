import { appendFileSync, existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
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
  const assistant = (usage: Record<string, number>, isSidechain = false, model: string | null = 'claude-sonnet-5-5') => ({
    type: 'assistant', isSidechain, message: { id: `msg_${(counter += 1)}`, role: 'assistant', ...(model === null ? {} : { model }), usage },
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
    expect(await claudeContext(path, 'claude-sonnet-5-5')).toEqual({ used: 42_020, window: 1_000_000 });
    expect(await claudeContext(path, 'claude-sonnet-4-5')).toEqual({ used: 42_020, window: 200_000 });
    expect(await claudeContext(path, 'claude-sonnet-4-6[1m]')).toEqual({ used: 42_020, window: 1_000_000 });
  });

  it('over 200k can only be a 1M window, whatever the card says', async () => {
    const path = put(join(tempDir('ctx-claude-'), 'abc.jsonl'), [assistant({ input_tokens: 5, cache_creation_input_tokens: 10_000, cache_read_input_tokens: 240_000 })]);
    expect(await claudeContext(path, 'sonnet')).toEqual({ used: 250_005, window: 1_000_000 });
  });

  // Official ids and windows: .superpowers/sdd/2026-11-06-session-board-phase-2/context-windows.md
  it('is 1M for every id the docs list as 1M by default, with or without [1m]', () => {
    const native = [
      'claude-fable-5-1', 'claude-fable-5', 'claude-mythos-5-1', 'claude-mythos-5', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7',
      'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-haiku-5-5',
    ];
    expect(native.map(claudeWindow)).toEqual(native.map(() => 1_000_000));
    expect(native.map((id) => claudeWindow(`${id}[1m]`))).toEqual(native.map(() => 1_000_000));
  });

  it('is 1M for Opus 4.6 and Sonnet 4.6 only through [1m], 200k without it', () => {
    expect([claudeWindow('claude-opus-4-6[1m]'), claudeWindow('claude-sonnet-4-6[1m]'), claudeWindow('opus[1m]'), claudeWindow('sonnet[1m]')]).toEqual([1_000_000, 1_000_000, 1_000_000, 1_000_000]);
    expect([claudeWindow('claude-opus-4-6'), claudeWindow('claude-sonnet-4-6')]).toEqual([200_000, 200_000]);
  });

  it('is 200k for the 4.5 models, by dated id and by alias', () => {
    const ids = [
      'claude-opus-4-5-20251101', 'claude-opus-4-5', 'claude-sonnet-4-5-20250929', 'claude-sonnet-4-5', 'claude-haiku-4-5-20251001', 'claude-haiku-4-5',
    ];
    expect(ids.map(claudeWindow)).toEqual(ids.map(() => 200_000));
  });

  it('is unknown, not a guess, for an alias, an id the docs do not list, or no model', async () => {
    const unknown = [null, 'opus', 'sonnet', 'haiku', 'fable', 'best', 'opusplan', 'default', 'haiku[1m]', 'claude-opus-5-6', 'claude-sonnet-6', 'claude-sonnet-4-5[1m]', 'anthropic.claude-sonnet-4-5-20250929-v1:0', 'gpt-5'];
    expect(unknown.map(claudeWindow)).toEqual(unknown.map(() => null));
    const path = put(join(tempDir('ctx-claude-'), 'abc.jsonl'), [assistant({ input_tokens: 600, cache_creation_input_tokens: 4_000, cache_read_input_tokens: 110_000 }, false, null)]);
    expect(await claudeContext(path, 'claude-opus-5-6')).toEqual({ used: 114_600, window: null, model: 'claude-opus-5-6' });
    expect(await claudeContext(path, 'claude-opus-5-5')).toEqual({ used: 114_600, window: 1_000_000 });
    expect(await claudeContext(path, null)).toEqual({ used: 114_600, window: null });
  });

  // A card on the default model has no model of its own; a transcript names the model that really answered, by its full id.
  it("takes the window from the model the transcript's last answer names when the card names none or only an alias", async () => {
    const usage = { input_tokens: 600, cache_creation_input_tokens: 4_000, cache_read_input_tokens: 110_000 };
    const opus = put(join(tempDir('ctx-claude-'), 'abc.jsonl'), [assistant(usage, false, 'claude-opus-5-5')]);
    const old = put(join(tempDir('ctx-claude-'), 'abc.jsonl'), [assistant(usage, false, 'claude-sonnet-4-5-20250929')]);
    const unknown = put(join(tempDir('ctx-claude-'), 'abc.jsonl'), [assistant(usage, false, 'claude-opus-5-6')]);

    expect(await Promise.all([null, 'opus', 'default'].map((card) => claudeContext(opus, card)))).toEqual(Array(3).fill({ used: 114_600, window: 1_000_000 }));
    expect(await claudeContext(old, null)).toEqual({ used: 114_600, window: 200_000 });
    expect(await claudeContext(unknown, 'opus')).toEqual({ used: 114_600, window: null, model: 'claude-opus-5-6' });
  });

  it('knows an id by its family, whatever dated suffix, bracket marker, provider prefix or case it comes in', () => {
    const forms: [string, number | null][] = [
      ['claude-opus-5-5-20261101', 1_000_000], ['claude-opus-5-5-20261101[1m]', 1_000_000], ['claude-opus-5-5[1M]', 1_000_000], ['CLAUDE-Opus-5-5', 1_000_000],
      ['claude:claude-opus-5-5', 1_000_000], ['anthropic/claude-opus-5-5', 1_000_000], ['claude-sonnet-4-5[200k]', 200_000], ['claude-haiku-4-5-20251001[200k]', 200_000],
      ['claude-3-7-sonnet-20250219', 200_000], ['claude-opus-5-6-20261101', null], ['claude-sonnet-4-5-20250929[1m]', null],
    ];
    expect(forms.map(([id]) => [id, claudeWindow(id)])).toEqual(forms);
  });

  it("is the last request's count when one answer ran several requests: their iterations are not added up", async () => {
    const request = (cacheRead: number) => ({ type: 'message', input_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: cacheRead, output_tokens: 20 });
    const iterations = [request(30_000), request(30_000), request(31_000)];
    const total = iterations.reduce((sum, one) => ({ ...one, input_tokens: sum.input_tokens + one.input_tokens, cache_read_input_tokens: sum.cache_read_input_tokens + one.cache_read_input_tokens }));
    const path = put(join(tempDir('ctx-claude-'), 'abc.jsonl'), [
      { type: 'user', isSidechain: false, message: { role: 'user', content: 'hi' } },
      { type: 'assistant', isSidechain: false, message: { id: 'msg_1', role: 'assistant', model: 'claude-opus-4-8', usage: { ...total, iterations } } },
    ]);
    expect(await claudeContext(path, 'claude-opus-4-8')).toEqual({ used: 31_003, window: 1_000_000 });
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
    expect([await claudeContext(far, 'claude-sonnet-4-5'), await claudeContext(wide, 'claude-sonnet-4-5')]).toEqual([{ used: 42_020, window: 200_000 }, { used: 63_030, window: 200_000 }]);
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

  it("takes the window from the rollout's own model_context_window, whatever it is, and has none without it", async () => {
    const dir = tempDir('ctx-codex-');
    const withWindow = (last: number, window: number) => ({
      type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: usage(last), model_context_window: window }, rate_limits: null },
    });
    const small = put(join(dir, 'rollout-2026-11-06T10-00-00-a.jsonl'), [withWindow(10_000, 128_000), withWindow(20_000, 272_000)]);
    const large = put(join(dir, 'rollout-2026-11-06T10-00-00-b.jsonl'), [withWindow(30_000, 1_050_000)]);
    const none = put(join(dir, 'rollout-2026-11-06T10-00-00-c.jsonl'), [
      { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: usage(30_000) }, rate_limits: null } },
    ]);
    expect([await codexContext(small), await codexContext(large), await codexContext(none)]).toEqual([{ used: 20_000, window: 272_000 }, { used: 30_000, window: 1_050_000 }, null]);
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

  it("from the session's last assistant message", async () => {
    const dir = tempDir('ctx-opencode-');
    const none = join(dir, 'models.json');
    const path = opencodeDb(join(dir, 'opencode.db'), [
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
    expect(await opencodeContext(path, 's1', none)).toEqual({ used: 50_000, window: null });
    expect(await opencodeContext(path, 's2', none)).toEqual({ used: 5_000, window: null });
    // The window of a model with a larger one is not known: not shown rather than over 100%.
    expect(await opencodeContext(path, 's4', none)).toBeNull();
  });

  it('is not waited for when another process holds the db', async () => {
    const dir = tempDir('ctx-opencode-');
    const path = opencodeDb(join(dir, 'opencode.db'), [['s1', 'm1', 1, assistant({ total: 10_000 })]]);
    const writer = new DatabaseSync(path);
    writer.exec('BEGIN EXCLUSIVE');
    onTestFinished(() => {
      writer.exec('ROLLBACK');
      writer.close();
    });
    const started = performance.now();
    expect(await opencodeContext(path, 's1', join(dir, 'models.json'))).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('opencode window', () => {
  const reply = (total: number, modelID = 'm1', providerID = 'p1') => ({ role: 'assistant', providerID, modelID, tokens: { total } });
  const cache = (dir: string, context: number): string => {
    const path = join(dir, 'cache', 'opencode', 'models.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ p1: { models: { m1: { limit: { context, output: 32_000 } }, 'no-limit': {} } } }));
    return path;
  };
  const touch = (path: string, at: string) => utimesSync(path, new Date(at), new Date(at));

  it("is the context limit of the message's model in the models cache, unknown when it names none", async () => {
    const dir = tempDir('ctx-opencode-');
    const path = opencodeDb(join(dir, 'opencode.db'), [
      ['s1', 'a', 1, reply(150_000)],
      ['s2', 'b', 2, reply(250_000)],
      ['s3', 'c', 3, reply(50_000, 'other-model')],
      ['s4', 'd', 4, reply(50_000, 'm1', 'other-provider')],
      ['s5', 'e', 5, reply(50_000, 'no-limit')],
    ]);
    const models = cache(dir, 1_000_000);
    const garbage = join(dir, 'garbage.json');
    writeFileSync(garbage, 'not json');

    const pending = opencodeContext(path, 's1', models);
    expect(pending).toBeInstanceOf(Promise);
    expect(await pending).toEqual({ used: 150_000, window: 1_000_000 });
    expect(await opencodeContext(path, 's2', models)).toEqual({ used: 250_000, window: 1_000_000 });
    const fallback = { used: 50_000, window: null };
    expect([
      await opencodeContext(path, 's3', models), await opencodeContext(path, 's4', models), await opencodeContext(path, 's5', models),
      await opencodeContext(path, 's3', join(dir, 'missing.json')), await opencodeContext(path, 's3', garbage),
    ]).toEqual([fallback, fallback, fallback, fallback, fallback]);
  });

  it('parses the models cache once, and again when its modification time changes', async () => {
    const dir = tempDir('ctx-opencode-');
    const path = opencodeDb(join(dir, 'opencode.db'), [['s1', 'a', 1, reply(150_000)]]);
    const models = cache(dir, 1_000_000);
    touch(models, '2026-11-06T10:00:00Z');
    expect(await opencodeContext(path, 's1', models)).toEqual({ used: 150_000, window: 1_000_000 });

    cache(dir, 2_000_000);
    touch(models, '2026-11-06T10:00:00Z');
    expect(await opencodeContext(path, 's1', models)).toEqual({ used: 150_000, window: 1_000_000 });

    touch(models, '2026-11-06T10:05:00Z');
    expect(await opencodeContext(path, 's1', models)).toEqual({ used: 150_000, window: 2_000_000 });
  });

  it('reads a db that opencode left in WAL mode without creating a file next to it', async () => {
    const dir = tempDir('ctx-opencode-');
    const path = join(dir, 'opencode.db');
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(MESSAGE_TABLE);
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('a', 's1', 1, 1, JSON.stringify(reply(30_000)));
    db.close();
    expect(readdirSync(dir)).toEqual(['opencode.db']);

    expect(await opencodeContext(path, 's1', join(dir, 'models.json'))).toEqual({ used: 30_000, window: null });
    expect(readdirSync(dir)).toEqual(['opencode.db']);
  });

  it('sees what a running opencode has written but not yet checkpointed', async () => {
    const dir = tempDir('ctx-opencode-');
    const path = join(dir, 'opencode.db');
    const writer = new DatabaseSync(path);
    onTestFinished(() => writer.close());
    writer.exec('PRAGMA journal_mode=WAL');
    writer.exec(MESSAGE_TABLE);
    const insert = writer.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)');
    insert.run('a', 's1', 1, 1, JSON.stringify(reply(30_000)));
    insert.run('b', 's1', 2, 2, JSON.stringify(reply(70_000)));
    expect([existsSync(`${path}-wal`), existsSync(`${path}-shm`)]).toEqual([true, true]);

    expect(await opencodeContext(path, 's1', join(dir, 'models.json'))).toEqual({ used: 70_000, window: null });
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
    const none = join(dir, 'models.json');
    expect([await opencodeContext(missingDb, 's1', none), await opencodeContext(garbage, 's1', none), await opencodeContext(noAssistant, 's1', none), await opencodeContext(noAssistant, 'nope', none)]).toEqual([null, null, null, null]);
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
