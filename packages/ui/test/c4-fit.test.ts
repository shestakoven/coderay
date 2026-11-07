import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { C4Container, C4Model, PlanView } from '@ide/protocol';
import { c4FitOptions, resizeRefit } from '../src/c4/c4-fit';
import { c4NodePlans } from '../src/plan/c4-marks';
import { EMPTY_MARKS, planMarks } from '../src/plan/plan-state';
import { demoSnapshot } from './snapshot';

// c4FitOptions(nodeIds, plans) is what C4View hands fitView: nodeIds are the nodes on the map now, plans is c4NodePlans(...) for them.
// resizeRefit({ width, height, fit, holding, settleMs }) is the policy C4View runs for the size of its own box: resized(w, h) is what its
// ResizeObserver reports, moved() what a pan, zoom, node drag or expand does, rearm() what Fit, Reset layout, a layout change or a root change do.

const container = (id: string, components: [string, number][]): C4Container => ({
  id, name: id, role: 'api', tech: 'Python', launch: [], entryFiles: [], entryMissing: [], files: 0,
  components: components.map(([component, near]) => ({ id: component, files: 1, near, containers: 1 })), componentLinks: [], group: null, evidence: [],
});
const model: C4Model = {
  containers: [container('backend', [['folder:src/api', 2]]), container('worker', [['folder:src/db', 2]]), container('docs', [['folder:src/docs', 1]])],
  externals: [], links: [], tooling: [], warnings: [],
};
const nodes = (...ids: string[]) => ids.map((id) => ({ id, type: 'container' }));

// demoSnapshot: folder:src/api holds src/api/a.ts, folder:src/db holds src/db/c.ts.
const planOf = (targets: { path: string; op: 'modify' | 'create' }[]): PlanView => ({
  id: 'p', version: 1, goal: 'g', status: 'proposed', approvedBy: null,
  steps: [{ key: 'plan', order: 0, title: 'Plan', rationale: '', status: 'pending', targets }],
  scope: { paths: [], globs: [] }, owners: { 'src/api/a.ts': 'folder:src/api', 'src/db/c.ts': 'folder:src/db' },
  review: { auto: false, notes: [] }, feedback: null, flow: null, proposedAt: 1, decidedAt: null,
});
const plansFor = (targets: { path: string; op: 'modify' | 'create' }[], ...ids: string[]) =>
  c4NodePlans(nodes(...ids), model, planMarks(planOf(targets), demoSnapshot()));

describe('c4FitOptions', () => {
  it('fits the marked nodes at a zoom of about 1 when the plan marks some', () => {
    const ids = ['docs', 'worker', 'backend'];
    const plans = plansFor([{ path: 'src/api/a.ts', op: 'modify' }, { path: 'src/db/c.ts', op: 'modify' }], ...ids);
    const options = c4FitOptions(ids, plans);

    // In the order of the map, without the node nothing marks.
    expect(options.nodes).toEqual([{ id: 'worker' }, { id: 'backend' }]);
    expect(options.maxZoom).toBeGreaterThan(0.75);
    expect(options.maxZoom).toBeLessThanOrEqual(1.25);
    expect(options.padding).toEqual(expect.any(Number));
  });

  it('fits the whole map when nothing on it is marked, and one marked node narrows it', () => {
    const ids = ['docs', 'worker', 'backend'];
    const options = c4FitOptions(ids, c4NodePlans(nodes(...ids), model, EMPTY_MARKS));
    expect([options.nodes, options.maxZoom, typeof options.padding]).toEqual([undefined, undefined, 'number']);

    // A marked node that is not on the map now (folded into a group, or left behind by another root) does not narrow the fit.
    const plans = plansFor([{ path: 'src/api/a.ts', op: 'modify' }], 'backend', 'docs');
    const elsewhere = c4FitOptions(['docs'], plans);
    expect([plans.has('backend'), elsewhere.nodes, elsewhere.maxZoom]).toEqual([true, undefined, undefined]);

    // One marked node is enough to narrow it.
    expect(c4FitOptions(['docs', 'backend'], plans).nodes).toEqual([{ id: 'backend' }]);
  });
});

describe('resizeRefit', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const start = (holding: () => boolean = () => false) => {
    const fit = vi.fn();
    return { fit, refit: resizeRefit({ width: 600, height: 400, fit, holding, settleMs: 120 }) };
  };

  it('fits once after the size has been still, and not for a size it already had', () => {
    const { fit, refit } = start();
    refit.resized(600, 400);
    vi.advanceTimersByTime(1000);
    expect(fit).not.toHaveBeenCalled();

    refit.resized(640, 400);
    vi.advanceTimersByTime(119);
    expect(fit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fit).toHaveBeenCalledTimes(1);

    // Resizes in a row are one resize that ends when the last one has been still.
    refit.resized(700, 400);
    vi.advanceTimersByTime(60);
    refit.resized(760, 400);
    vi.advanceTimersByTime(119);
    expect(fit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(fit).toHaveBeenCalledTimes(2);

    refit.resized(760, 400);
    vi.advanceTimersByTime(1000);
    expect(fit).toHaveBeenCalledTimes(2);
  });

  it('waits while it is held, as in a splitter drag, and fits once when the hold ends', () => {
    let held = true;
    const { fit, refit } = start(() => held);
    refit.resized(640, 400);
    vi.advanceTimersByTime(1000);
    refit.resized(700, 400);
    vi.advanceTimersByTime(1000);
    expect(fit).not.toHaveBeenCalled();

    held = false;
    vi.advanceTimersByTime(120);
    expect(fit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(fit).toHaveBeenCalledTimes(1);
  });

  it('stops fitting once the user has moved, until it is armed again', () => {
    const { fit, refit } = start();
    refit.moved();
    refit.resized(640, 400);
    vi.advanceTimersByTime(1000);
    expect(fit).not.toHaveBeenCalled();

    // Arming does not fit by itself: Fit, Reset layout and the like do that.
    refit.rearm();
    vi.advanceTimersByTime(1000);
    expect(fit).not.toHaveBeenCalled();
    refit.resized(760, 400);
    vi.advanceTimersByTime(120);
    expect(fit).toHaveBeenCalledTimes(1);

    // A fit that is waiting for the size to settle is dropped by a move, and by the end of the view.
    refit.resized(800, 400);
    vi.advanceTimersByTime(60);
    refit.moved();
    vi.advanceTimersByTime(1000);
    expect(fit).toHaveBeenCalledTimes(1);

    refit.rearm();
    refit.resized(840, 400);
    refit.dispose();
    vi.advanceTimersByTime(1000);
    expect(fit).toHaveBeenCalledTimes(1);
  });
});
