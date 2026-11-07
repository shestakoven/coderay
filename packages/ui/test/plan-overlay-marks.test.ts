import { describe, expect, it } from 'vitest';
import type { CardPlanStatus, CardPlanView, PlanPartKind, PlanPartView } from '@ide/protocol';
import { overlayFor, planViewOf } from '../src/scheme/plan-overlay-marks';
import { planMarks } from '../src/plan/plan-state';
import { demoSnapshot } from './snapshot';

// demoSnapshot: folder:src/api holds src/api/a.ts and b.ts, folder:src/db holds src/db/c.ts.
const snapshot = demoSnapshot();

const part = (path: string, kind: PlanPartKind): PlanPartView => ({ path, role: 'role', kind, closest: null, alreadyExists: kind === 'change' || kind === 'read', why: null });

const planOf = (status: CardPlanStatus, parts: PlanPartView[] = [part('src/api/a.ts', 'change')]): CardPlanView => ({
  id: 'plan-1', revision: 1, title: 'Add retries', summary: 'Retry failed sends', parts, links: [], status, editedBeforeAnswer: [],
  worktreeOutside: false, indexReady: true, gitless: false, proposedAt: 100, decidedAt: null,
});

describe('planViewOf', () => {
  it('maps change and new parts to targets with their owners', () => {
    const plan = planOf('pending', [part('src/api/a.ts', 'change'), part('src/api/new.ts', 'new'), part('src/db/c.ts', 'read'), part('src/gone.ts', 'missing'), part('docs/guide.md', 'change')]);
    const view = planViewOf(plan, snapshot);

    // One step holds every change and new part, in order; read and missing parts are not work.
    expect(view.steps).toHaveLength(1);
    expect(view.steps[0]!.targets).toEqual([{ path: 'src/api/a.ts', op: 'modify' }, { path: 'src/api/new.ts', op: 'create' }, { path: 'docs/guide.md', op: 'modify' }]);

    // Every target path has an owner entry (null when no component holds it): a path without one is read as a directory.
    expect(view.owners['src/api/a.ts']).toBe('folder:src/api');
    expect([view.owners['src/api/new.ts'], view.owners['docs/guide.md']]).toEqual([null, null]);
    expect([Object.hasOwn(view.owners, 'src/api/new.ts'), Object.hasOwn(view.owners, 'docs/guide.md')]).toEqual([true, true]);

    const marks = planMarks(view, snapshot);
    expect([...marks.components.keys()]).toEqual(['folder:src/api']);
    expect([...marks.components.get('folder:src/api')!.files]).toEqual(['src/api/a.ts']);
    expect(marks.other.map(({ path, op }) => [path, op])).toEqual([['src/api/new.ts', 'create'], ['docs/guide.md', 'modify']]);
  });

  it('is approved once the owner approved or answered, and proposed until then', () => {
    const statusOf = (status: CardPlanStatus) => planViewOf(planOf(status), snapshot).status;
    expect((['pending', 'notes', 'approved', 'answered'] as const).map(statusOf)).toEqual(['proposed', 'proposed', 'approved', 'approved']);
  });
});

describe('overlayFor', () => {
  it('dims others only while pending', () => {
    const shown = (status: CardPlanStatus) => {
      const overlay = overlayFor(planOf(status), snapshot);
      return [status, overlay.dimOthers, overlay.marks.components.has('folder:src/api')];
    };
    expect((['pending', 'notes', 'approved', 'answered'] as const).map(shown)).toEqual([
      ['pending', true, true], ['notes', false, true], ['approved', false, true], ['answered', false, true],
    ]);

    // Without a plan the context stays as it is by default: nothing marked, nothing dimmed, no prompt, no focus.
    const none = overlayFor(null, snapshot);
    expect([none.marks.components.size, none.marks.files.size, none.marks.ghosts, none.marks.other, none.dimOthers, none.focus, none.prompt, none.prompts])
      .toEqual([0, 0, [], [], false, null, null, []]);
  });

  it('dims nothing while the pending plan marks no component', () => {
    const dims = (parts: PlanPartView[]) => overlayFor(planOf('pending', parts), snapshot).dimOthers;
    // A new file nothing owns, a change nothing owns, a part that is only read and no parts at all leave nothing on the map to look at.
    expect([
      dims([part('src/api/new.ts', 'new')]), dims([part('docs/guide.md', 'change')]), dims([part('src/api/a.ts', 'read')]), dims([]),
      dims([part('src/api/new.ts', 'new'), part('src/api/a.ts', 'change')]),
    ]).toEqual([false, false, false, false, true]);
  });

  it('marks nothing for a superseded plan', () => {
    const overlay = overlayFor(planOf('superseded'), snapshot);
    expect([overlay.marks.components.size, overlay.marks.files.size, overlay.marks.other, overlay.dimOthers]).toEqual([0, 0, [], false]);
  });
});
