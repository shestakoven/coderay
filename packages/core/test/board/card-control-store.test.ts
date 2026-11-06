import { linkSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CardPlanView } from '@ide/protocol';
import { CardControlStore, type CardControlRecord } from '../../src/board/card-control-store';
import { tempDir } from '../helpers';

function setup() {
  const path = join(tempDir('ide-board-control-'), 'board-control.json');
  return { path, open: () => new CardControlStore({ path }), store: new CardControlStore({ path }) };
}

const EMPTY: CardControlRecord = { plans: [], review: null, spans: {}, fingerprint: null };

const plan = (id: string): CardPlanView => ({
  id, revision: 1, title: 'Fix policy', summary: 'Move the check', parts: [], links: [], status: 'pending',
  editedBeforeAnswer: [], worktreeOutside: false, indexReady: true, gitless: false, proposedAt: 1, decidedAt: null,
});

const record = (over: Partial<CardControlRecord> = {}): CardControlRecord => ({ ...EMPTY, ...over });

describe('CardControlStore', () => {
  it('recovers from a corrupt file', () => {
    const { path, store } = setup();
    writeFileSync(path, '{nope');

    expect(store.read('c1')).toEqual(EMPTY);
    expect(store.all()).toEqual({});
    expect(readFileSync(`${path}.broken`, 'utf8')).toBe('{nope');

    store.write('c1', record({ plans: [plan('p1')] }));
    expect(store.read('c1').plans.map((p) => p.id)).toEqual(['p1']);
  });

  it('keeps spans per workdir', () => {
    const { open, store } = setup();
    const spans = {
      '/repo/app': { workdir: '/repo/app', head: 'abc123', dirty: { 'src/a.ts': 'h1', 'old.ts': null }, at: 10 },
      '/repo/app-tree': { workdir: '/repo/app-tree', head: null, dirty: {}, at: 20 },
    };
    store.write('c1', record({ spans, fingerprint: { head: 'abc123', files: { 'src/a.ts': 'h1' } } }));
    store.write('c2', record({ spans: { '/repo/other': { workdir: '/repo/other', head: 'def456', dirty: {}, at: 30 } } }));

    const reopened = open();
    expect(reopened.read('c1').spans).toEqual(spans);
    expect(reopened.read('c1').fingerprint).toEqual({ head: 'abc123', files: { 'src/a.ts': 'h1' } });
    expect(Object.keys(reopened.read('c2').spans)).toEqual(['/repo/other']);

    reopened.write('c2', record({ spans: {} }));
    expect(open().read('c1').spans).toEqual(spans);
  });

  it('writes a private file the next store can read, and forgets a removed card', () => {
    const { path, store } = setup();
    expect(store.read('unknown')).toEqual(EMPTY);

    store.write('c1', record({ plans: [plan('p1')] }));
    store.write('c2', record({ plans: [plan('p2')] }));
    store.remove('c1');
    store.remove('never-existed');

    expect(Object.keys(store.all())).toEqual(['c2']);
    expect(store.read('c1')).toEqual(EMPTY);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ version: 1, cards: { c2: { plans: [{ id: 'p2' }] } } });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(path))).toEqual(['board-control.json']);
  });

  it('replaces the file instead of rewriting it', () => {
    const { path, store } = setup();
    store.write('c1', record({ plans: [plan('p1')] }));
    const before = readFileSync(path, 'utf8');
    const kept = join(dirname(path), 'kept.json');
    linkSync(path, kept);

    store.write('c2', record({ plans: [plan('p2')] }));

    expect(readFileSync(kept, 'utf8')).toBe(before);
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')).cards)).toEqual(['c1', 'c2']);
  });

  it('hands out and keeps copies', () => {
    const { store } = setup();
    const given = record({ plans: [plan('p1')] });
    store.write('c1', given);
    given.plans.length = 0;

    const read = store.read('c1');
    read.plans.length = 0;
    store.all().c1!.plans.length = 0;

    expect(store.read('c1').plans.map((p) => p.id)).toEqual(['p1']);
  });
});
