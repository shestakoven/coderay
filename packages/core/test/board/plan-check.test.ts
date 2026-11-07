import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { FileEdge } from '@ide/protocol';
import { checkPlan, closestPath, normalizePlanPath, type PlanCheckInput } from '../../src/board/plan-check';
import { workdirOf, type Workdir } from '../../src/board/workdir';
import { isolateGit, makeRepo } from '../git/fixture';
import { tempDir, writeTree } from '../helpers';

isolateGit();

const set = (...paths: string[]): Set<string> => new Set(paths);
const edge = (from: string, to: string): FileEdge => ({ from, to, kind: 'import' });

function input(root: string, over: Partial<PlanCheckInput> = {}): PlanCheckInput {
  return { parts: [], links: [], root, workdir: { top: root, relation: 'root' }, indexed: set(), tracked: set(), exists: () => false, edges: [], indexReady: true, ...over };
}

describe('plan-check', () => {
  it('a relative path resolves against the root even from a subfolder', async () => {
    const root = await makeRepo({ 'packages/core/a.ts': 'a' });
    const workdir = (await workdirOf(root, join(root, 'packages/core')))!;
    const exists = vi.fn((rel: string) => existsSync(join(workdir.top, rel)));

    const { parts } = checkPlan(input(root, { workdir, exists, parts: [{ path: 'packages/core/a.ts', role: 'edit', kind: 'change' }] }));

    expect(exists).toHaveBeenCalledWith('packages/core/a.ts');
    expect(parts).toEqual([{ path: 'packages/core/a.ts', role: 'edit', kind: 'change', closest: null, alreadyExists: false, why: null }]);
  });

  it('draws an existing indexed file as given', () => {
    const exists = vi.fn(() => false);
    const { parts } = checkPlan(input(tempDir('plan-check-'), {
      indexed: set('src/a.ts', 'src/b.ts'),
      tracked: set('config/app.json'),
      exists,
      parts: [
        { path: 'src/a.ts', role: 'entry', kind: 'read' },
        { path: 'src/b.ts', role: 'edit', kind: 'change' },
        { path: 'config/app.json', role: 'settings', kind: 'read' },
      ],
    }));

    expect(parts).toEqual([
      { path: 'src/a.ts', role: 'entry', kind: 'read', closest: null, alreadyExists: false, why: null },
      { path: 'src/b.ts', role: 'edit', kind: 'change', closest: null, alreadyExists: false, why: null },
      { path: 'config/app.json', role: 'settings', kind: 'read', closest: null, alreadyExists: false, why: null },
    ]);
  });

  it('a declared new file that exists becomes change with already exists', () => {
    const { parts } = checkPlan(input(tempDir('plan-check-'), {
      indexed: set('src/old.ts', 'src/policy/policy.ts'),
      exists: (rel) => rel === 'docs/draft.md',
      parts: [
        { path: 'src/old.ts', role: 'rewrite', kind: 'new' },
        { path: 'docs/draft.md', role: 'notes', kind: 'new' },
        { path: 'src/fresh.ts', role: 'helper', kind: 'new' },
        { path: 'src/policy/policy-check.ts', role: 'checks', kind: 'new' },
      ],
    }));

    expect(parts).toEqual([
      { path: 'src/old.ts', role: 'rewrite', kind: 'change', closest: null, alreadyExists: true, why: null },
      { path: 'docs/draft.md', role: 'notes', kind: 'change', closest: null, alreadyExists: true, why: null },
      { path: 'src/fresh.ts', role: 'helper', kind: 'new', closest: null, alreadyExists: false, why: null },
      { path: 'src/policy/policy-check.ts', role: 'checks', kind: 'new', closest: null, alreadyExists: false, why: null },
    ]);
  });

  it('a missing change target names the closest real path', () => {
    const { parts } = checkPlan(input(tempDir('plan-check-'), {
      indexed: set('packages/core/src/policy/policy.ts', 'packages/core/src/gate/hook-gate.ts', 'packages/protocol/src/index.ts'),
      tracked: set('config/settings.json'),
      parts: [
        { path: 'packages/core/src/gate/policy.ts', role: 'edit', kind: 'change' },
        { path: 'config/settngs.json', role: 'read', kind: 'read' },
      ],
    }));

    expect(parts).toEqual([
      { path: 'packages/core/src/gate/policy.ts', role: 'edit', kind: 'missing', closest: 'packages/core/src/policy/policy.ts', alreadyExists: false, why: null },
      { path: 'config/settngs.json', role: 'read', kind: 'missing', closest: 'config/settings.json', alreadyExists: false, why: null },
    ]);
  });

  it('a far-off path has no closest', () => {
    const { parts } = checkPlan(input(tempDir('plan-check-'), {
      indexed: set('packages/core/src/gate/hook-gate.ts', 'packages/protocol/src/index.ts', 'src/a.ts'),
      parts: [{ path: 'docs/unrelated/notes.md', role: 'edit', kind: 'change' }],
    }));

    expect(parts).toEqual([{ path: 'docs/unrelated/notes.md', role: 'edit', kind: 'missing', closest: null, alreadyExists: false, why: null }]);
  });

  it('a path outside the project is missing without a closest', () => {
    const root = tempDir('plan-check-');
    const elsewhere = tempDir('plan-elsewhere-');
    const { parts } = checkPlan(input(root, {
      indexed: set('src/a.ts'),
      parts: [{ path: join(elsewhere, 'src/a.ts'), role: 'edit', kind: 'change' }],
    }));

    expect(parts).toEqual([{ path: join(elsewhere, 'src/a.ts'), role: 'edit', kind: 'missing', closest: null, alreadyExists: false, why: null }]);
  });

  it('a repeated path keeps the first part', () => {
    const root = tempDir('plan-check-');
    const { parts } = checkPlan(input(root, {
      indexed: set('src/a.ts'),
      parts: [
        { path: 'src/a.ts', role: 'first', kind: 'change' },
        { path: join(root, 'src/a.ts'), role: 'second', kind: 'read' },
      ],
    }));

    expect(parts).toEqual([{ path: 'src/a.ts', role: 'first', kind: 'change', closest: null, alreadyExists: false, why: null }]);
  });

  it('an untracked present file counts as existing without code links', () => {
    const { parts, links } = checkPlan(input(tempDir('plan-check-'), {
      indexed: set('src/a.ts'),
      exists: (rel) => rel === 'notes/todo.md',
      edges: [edge('src/a.ts', 'src/c.ts')],
      parts: [
        { path: 'src/a.ts', role: 'edit', kind: 'change' },
        { path: 'notes/todo.md', role: 'notes', kind: 'change' },
      ],
      links: [{ from: 'src/a.ts', to: 'notes/todo.md' }],
    }));

    expect(parts[1]).toEqual({ path: 'notes/todo.md', role: 'notes', kind: 'change', closest: null, alreadyExists: false, why: null });
    expect(links).toEqual([{ from: 'src/a.ts', to: 'notes/todo.md', source: 'agent', label: null }]);
  });

  it('links come from the code, claims are marked, the agent\'s links keep their order and the other code links follow in order', () => {
    const { links } = checkPlan(input(tempDir('plan-check-'), {
      indexed: set('src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/z.ts'),
      edges: [edge('src/d.ts', 'src/a.ts'), edge('src/b.ts', 'src/d.ts'), edge('src/a.ts', 'src/z.ts'), edge('src/a.ts', 'src/d.ts'), edge('src/b.ts', 'src/c.ts'), edge('src/a.ts', 'src/b.ts')],
      parts: ['a', 'b', 'c', 'd'].map((name) => ({ path: `src/${name}.ts`, role: name, kind: 'change' as const })),
      links: [
        { from: 'src/c.ts', to: 'src/b.ts' },
        { from: 'src/x.ts', to: 'src/a.ts' },
        { from: 'src/b.ts', to: 'src/c.ts' },
        { from: 'src/a.ts', to: 'src/c.ts' },
        { from: 'src/a.ts', to: 'src/b.ts' },
      ],
    }));

    expect(links).toEqual([
      { from: 'src/c.ts', to: 'src/b.ts', source: 'agent', label: null },
      { from: 'src/b.ts', to: 'src/c.ts', source: 'code', label: null },
      { from: 'src/a.ts', to: 'src/c.ts', source: 'agent', label: null },
      { from: 'src/a.ts', to: 'src/b.ts', source: 'code', label: null },
      { from: 'src/a.ts', to: 'src/d.ts', source: 'code', label: null },
      { from: 'src/b.ts', to: 'src/d.ts', source: 'code', label: null },
      { from: 'src/d.ts', to: 'src/a.ts', source: 'code', label: null },
    ]);
  });

  it('checkPlan carries why and label, a code-only link has no label', () => {
    const { parts, links } = checkPlan(input(tempDir('plan-check-'), {
      indexed: set('src/a.ts', 'src/b.ts', 'src/c.ts'),
      edges: [edge('src/a.ts', 'src/b.ts'), edge('src/b.ts', 'src/c.ts')],
      parts: [
        { path: 'src/a.ts', role: 'entry', kind: 'read', why: '  Reads the budget before the edit.  ' },
        { path: 'src/b.ts', role: 'edit', kind: 'change', why: '   ' },
        { path: 'src/c.ts', role: 'edit', kind: 'change' },
        { path: 'src/fresh.ts', role: 'helper', kind: 'new', why: 'Holds the budget.' },
        { path: 'src/gone.ts', role: 'edit', kind: 'change', why: 'Used to hold the limit.' },
        { path: '../outside/x.ts', role: 'edit', kind: 'change', why: 'Lives elsewhere.' },
      ],
      links: [
        { from: 'src/a.ts', to: 'src/b.ts', label: 'asks the budget' },
        { from: 'src/c.ts', to: 'src/a.ts', label: 'hands the result back' },
      ],
    }));

    expect(parts.map((part) => [part.path, part.kind, part.why])).toEqual([
      ['src/a.ts', 'read', 'Reads the budget before the edit.'],
      ['src/b.ts', 'change', null],
      ['src/c.ts', 'change', null],
      ['src/fresh.ts', 'new', 'Holds the budget.'],
      ['src/gone.ts', 'missing', 'Used to hold the limit.'],
      ['../outside/x.ts', 'missing', 'Lives elsewhere.'],
    ]);
    expect(links).toEqual([
      { from: 'src/a.ts', to: 'src/b.ts', source: 'code', label: 'asks the budget' },
      { from: 'src/c.ts', to: 'src/a.ts', source: 'agent', label: 'hands the result back' },
      { from: 'src/b.ts', to: 'src/c.ts', source: 'code', label: null },
    ]);
  });

  it('a repeated link keeps the first and a link to itself is dropped', () => {
    const root = tempDir('plan-check-');
    const { links } = checkPlan(input(root, {
      indexed: set('src/a.ts', 'src/b.ts', 'src/c.ts'),
      edges: [edge('src/a.ts', 'src/a.ts')],
      parts: ['a', 'b', 'c'].map((name) => ({ path: `src/${name}.ts`, role: name, kind: 'change' as const })),
      links: [
        { from: 'src/a.ts', to: 'src/b.ts' },
        { from: 'src/c.ts', to: 'src/b.ts' },
        { from: join(root, 'src/a.ts'), to: 'src/b.ts' },
        { from: 'src/a.ts', to: join(root, 'src/a.ts') },
        { from: 'src/c.ts', to: 'src/c.ts' },
        { from: join(root, 'src/b.ts'), to: join(root, 'src/c.ts') },
      ],
    }));

    expect(links).toEqual([
      { from: 'src/a.ts', to: 'src/b.ts', source: 'agent', label: null },
      { from: 'src/c.ts', to: 'src/b.ts', source: 'agent', label: null },
      { from: 'src/b.ts', to: 'src/c.ts', source: 'agent', label: null },
    ]);
  });

  it('a link to a missing part stays a claim', () => {
    const { links } = checkPlan(input(tempDir('plan-check-'), {
      indexed: set('src/a.ts'),
      edges: [edge('src/a.ts', 'src/m.ts')],
      parts: [
        { path: 'src/a.ts', role: 'edit', kind: 'change' },
        { path: 'src/m.ts', role: 'edit', kind: 'change' },
      ],
      links: [{ from: 'src/a.ts', to: 'src/m.ts' }],
    }));

    expect(links).toEqual([{ from: 'src/a.ts', to: 'src/m.ts', source: 'agent', label: null }]);
  });

  it('a ../ path that escapes both the root and the worktree is missing without a closest', () => {
    const root = tempDir('plan-check-');
    const top = tempDir('plan-wt-');
    const { parts } = checkPlan(input(root, {
      workdir: { top, relation: 'worktree' },
      tracked: set('src/a.ts'),
      parts: [
        { path: '../escape/src/a.ts', role: 'edit', kind: 'change' },
        { path: `../${basename(top)}/src/a.ts`, role: 'edit', kind: 'change' },
      ],
    }));

    expect(parts).toEqual([
      { path: '../escape/src/a.ts', role: 'edit', kind: 'missing', closest: null, alreadyExists: false, why: null },
      { path: 'src/a.ts', role: 'edit', kind: 'change', closest: null, alreadyExists: false, why: null },
    ]);
  });

  it('checks a worktree outside the root on disk only', async () => {
    const root = tempDir('plan-check-');
    const top = tempDir('plan-wt-');
    await writeTree(top, { 'src/a.ts': 'a', 'src/c.ts': 'c' });
    const workdir: Workdir = { top, relation: 'worktree' };

    const { parts, links } = checkPlan(input(root, {
      workdir,
      indexed: set('src/a.ts', 'src/b.ts', 'src/c.ts'),
      edges: [edge('src/a.ts', 'src/c.ts'), edge('src/c.ts', 'src/a.ts')],
      exists: (rel) => existsSync(join(top, rel)),
      parts: [
        { path: 'src/a.ts', role: 'edit', kind: 'change' },
        { path: 'src/b.ts', role: 'edit', kind: 'change' },
        { path: 'src/c.ts', role: 'read', kind: 'read' },
      ],
      links: [{ from: 'src/a.ts', to: 'src/c.ts' }],
    }));

    expect(parts).toEqual([
      { path: 'src/a.ts', role: 'edit', kind: 'change', closest: null, alreadyExists: false, why: null },
      { path: 'src/b.ts', role: 'edit', kind: 'missing', closest: null, alreadyExists: false, why: null },
      { path: 'src/c.ts', role: 'read', kind: 'read', closest: null, alreadyExists: false, why: null },
    ]);
    expect(links).toEqual([{ from: 'src/a.ts', to: 'src/c.ts', source: 'agent', label: null }]);
  });

  it('checks 40 missing parts against a 50k index within 500 ms', () => {
    const indexed = new Set(Array.from({ length: 50_000 }, (_, i) => `${i.toString(36).padStart(8, 'k')}/${(i * 7).toString(36).padStart(8, 'm')}/${(i * 13).toString(36).padStart(8, 'n')}/p.md`));
    const twins = Array.from({ length: 40 }, (_, k) => `packages/core/src/policy/handler${k}.ts`);
    for (const twin of twins) indexed.add(twin);
    const parts = twins.map((_, k) => ({ path: `packages/core/src/gate/handler${k}.ts`, role: 'edit', kind: 'change' as const }));

    const started = performance.now();
    const checked = checkPlan(input(tempDir('plan-check-'), { indexed, parts })).parts;
    const elapsed = performance.now() - started;

    expect(checked.map((part) => part.kind)).toEqual(twins.map(() => 'missing'));
    expect(checked.map((part) => part.closest)).toEqual(twins);
    expect(elapsed).toBeLessThan(500);
  });

  it('marks every link a claim before the index is ready', () => {
    const onDisk = set('src/a.ts', 'src/b.ts', 'src/c.ts');
    const { parts, links } = checkPlan(input(tempDir('plan-check-'), {
      indexReady: false,
      indexed: set('src/a.ts', 'src/b.ts', 'src/c.ts', 'src/gone.ts'),
      edges: [edge('src/a.ts', 'src/b.ts'), edge('src/b.ts', 'src/c.ts')],
      exists: (rel) => onDisk.has(rel),
      parts: ['a', 'b', 'c', 'gone'].map((name) => ({ path: `src/${name}.ts`, role: name, kind: 'change' as const })),
      links: [{ from: 'src/a.ts', to: 'src/b.ts' }],
    }));

    expect(parts.map((part) => [part.path, part.kind])).toEqual([['src/a.ts', 'change'], ['src/b.ts', 'change'], ['src/c.ts', 'change'], ['src/gone.ts', 'missing']]);
    expect(links).toEqual([{ from: 'src/a.ts', to: 'src/b.ts', source: 'agent', label: null }]);
  });
});

describe('normalizePlanPath', () => {
  it('resolves against the root, and against an outside worktree for what lies in it', () => {
    const root = tempDir('plan-check-');
    const top = tempDir('plan-wt-');
    const elsewhere = tempDir('plan-elsewhere-');
    const inRoot: Workdir = { top: root, relation: 'root' };
    const outside: Workdir = { top, relation: 'worktree' };

    expect(normalizePlanPath('src/a.ts', root, inRoot)).toBe('src/a.ts');
    expect(normalizePlanPath('./src/a.ts', root, inRoot)).toBe('src/a.ts');
    expect(normalizePlanPath(join(root, 'src/a.ts'), root, inRoot)).toBe('src/a.ts');
    expect(normalizePlanPath('../escape.ts', root, inRoot)).toBeNull();
    expect(normalizePlanPath(join(elsewhere, 'x.ts'), root, inRoot)).toBeNull();
    expect(normalizePlanPath(join(top, 'src/a.ts'), root, inRoot)).toBeNull();

    expect(normalizePlanPath('src/a.ts', root, outside)).toBe('src/a.ts');
    expect(normalizePlanPath(join(root, 'src/a.ts'), root, outside)).toBe('src/a.ts');
    expect(normalizePlanPath(join(top, 'src/a.ts'), root, outside)).toBe('src/a.ts');
    expect(normalizePlanPath(join(elsewhere, 'x.ts'), root, outside)).toBeNull();
  });

  it('a relative path does not resolve against the repository top above a monorepo root', async () => {
    const repo = await makeRepo({ 'app/x.ts': 'x' });
    const root = join(repo, 'app');
    const workdir: Workdir = { top: repo, relation: 'root' };

    expect(normalizePlanPath('x.ts', root, workdir)).toBe('x.ts');
    expect(normalizePlanPath(`../${basename(repo)}/app/x.ts`, root, workdir)).toBeNull();
  });
});

describe('closestPath', () => {
  it('closestPath prefers the same basename then the longest shared directory', () => {
    const path = 'packages/core/src/gate/util.ts';
    const candidates = [
      'packages/core/src/gate/utils.ts',
      'packages/core/lib/util.ts',
      'x/y/util.ts',
      'deep/other/gate/util.ts',
      'src/gate/util.ts',
    ];

    expect(closestPath(path, candidates)).toBe('src/gate/util.ts');
    expect(closestPath(path, [...candidates].reverse())).toBe('src/gate/util.ts');
  });

  it('closestPath ranks the same basename and shared directories by the smaller edit distance, however far', () => {
    const gate = 'packages/core/src/gate/policy.ts';
    const near = ['apps/web/src/policy/policy.ts', 'packages/core/src/policy/policy.ts'];
    expect(closestPath(gate, near)).toBe('packages/core/src/policy/policy.ts');
    expect(closestPath(gate, [...near].reverse())).toBe('packages/core/src/policy/policy.ts');

    const index = ['apps/web/index.ts', 'packages/core/src/gates/index.ts'];
    expect(closestPath('packages/core/src/gate/index.ts', index)).toBe('packages/core/src/gates/index.ts');
    expect(closestPath('packages/core/src/gate/index.ts', [...index].reverse())).toBe('packages/core/src/gates/index.ts');

    const far = ['apps/web/lib/policy.ts', 'packages/web/src/lib/x/policy.ts'];
    expect(closestPath(gate, far)).toBe('packages/web/src/lib/x/policy.ts');
    expect(closestPath(gate, [...far].reverse())).toBe('packages/web/src/lib/x/policy.ts');
  });

  it('closestPath accepts a distance up to a third of the path, at most 8', () => {
    expect(closestPath('src/alpha/beta.ts', ['src/alphx/wxyz.ts'])).toBe('src/alphx/wxyz.ts');
    expect(closestPath('src/alpha/beta.ts', ['src/alpxx/wxyz.ts'])).toBeNull();
    expect(closestPath('src/alpha/beta.ts', ['src/alphx/wxyz.ts', 'src/alpha/bxxx.ts', 'src/alpxx/wxyz.ts'])).toBe('src/alpha/bxxx.ts');

    expect(closestPath('packages/core/src/gate/policy.ts', ['packages/core/src/gxxe/zzzzzz.ts'])).toBe('packages/core/src/gxxe/zzzzzz.ts');
    expect(closestPath('packages/core/src/gate/policy.ts', ['packages/core/src/gxxx/zzzzzz.ts'])).toBeNull();
    expect(closestPath('src/a.ts', [])).toBeNull();
  });

  it('closestPath breaks a tie by the smaller path', () => {
    const named = ['b/x/util.ts', 'a/x/util.ts'];
    expect(closestPath('z/x/util.ts', named)).toBe('a/x/util.ts');
    expect(closestPath('z/x/util.ts', [...named].reverse())).toBe('a/x/util.ts');

    const near = ['src/ad.ts', 'src/ac.ts'];
    expect(closestPath('src/ab.ts', near)).toBe('src/ac.ts');
    expect(closestPath('src/ab.ts', [...near].reverse())).toBe('src/ac.ts');
  });

  it('closestPath over 50k candidates finishes under 200 ms', () => {
    const candidates = Array.from({ length: 50_000 }, (_, i) => `packages/core/src/m${i % 500}/f${i}.ts`);
    candidates[25_000] = 'packages/core/src/gate/polic.ts';
    closestPath('packages/core/src/gate/policy.ts', candidates.slice(0, 200));

    const started = performance.now();
    const found = closestPath('packages/core/src/gate/policy.ts', candidates);
    const elapsed = performance.now() - started;

    expect(found).toBe('packages/core/src/gate/polic.ts');
    expect(elapsed).toBeLessThan(200);
  });
});
