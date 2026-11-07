import type { CardPlanView, MapSnapshot, PlanTarget, PlanView } from '@ide/protocol';
import { NO_PLAN_OVERLAY, type PlanOverlay } from '../plan/overlay';
import { planMarks } from '../plan/plan-state';

/** The card's plan as the map overlay reads plans: one step that changes its change parts and creates its new parts. */
export function planViewOf(plan: CardPlanView, snapshot: MapSnapshot): PlanView {
  const work = plan.parts.filter((part) => part.kind === 'change' || part.kind === 'new');
  const targets: PlanTarget[] = work.map((part) => ({ path: part.path, op: part.kind === 'new' ? 'create' : 'modify' }));
  const owners = Object.fromEntries(work.map(({ path }) => [path, snapshot.components.find((component) => component.files.includes(path))?.id ?? null]));
  return {
    id: plan.id,
    version: plan.revision,
    goal: plan.title,
    status: plan.status === 'approved' || plan.status === 'answered' ? 'approved' : 'proposed',
    approvedBy: null,
    steps: [{ key: 'plan', order: 0, title: plan.title, rationale: plan.summary, targets, status: 'pending' }],
    scope: { paths: [], globs: [] },
    owners,
    review: { auto: false, notes: [] },
    feedback: null,
    flow: null,
    proposedAt: plan.proposedAt,
    decidedAt: plan.decidedAt,
  };
}

/** What the C4 map marks for the card's plan: nothing without one or once it is superseded; while it waits for the owner the rest dims, if it marks anything. */
export function overlayFor(plan: CardPlanView | null, snapshot: MapSnapshot): PlanOverlay {
  if (!plan || plan.status === 'superseded') return NO_PLAN_OVERLAY;
  const marks = planMarks(planViewOf(plan, snapshot), snapshot);
  return { ...NO_PLAN_OVERLAY, marks, dimOthers: plan.status === 'pending' && marks.components.size > 0 };
}
