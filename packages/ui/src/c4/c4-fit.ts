import type { NodePlan } from '../plan/c4-marks';

export interface C4Fit {
  padding: number;
  maxZoom?: number;
  nodes?: { id: string }[];
}

const PADDING = 0.08;
/** Marked containers are read at their own size, never blown up past it. */
const MARKED_MAX_ZOOM = 1;

/** What a fit of the C4 map shows: the nodes on it that the plan marks, else the whole map. */
export function c4FitOptions(nodeIds: string[], plans: Map<string, NodePlan>): C4Fit {
  const marked = nodeIds.filter((id) => plans.has(id));
  return marked.length === 0 ? { padding: PADDING } : { padding: PADDING, maxZoom: MARKED_MAX_ZOOM, nodes: marked.map((id) => ({ id })) };
}

export interface ResizeRefit {
  /** The map's box has this size now. */
  resized(width: number, height: number): void;
  /** The user moved the map (pan, zoom, node drag, expand): resizes stop fitting it. */
  moved(): void;
  /** The map is fitted again (Fit, Reset layout, a layout or root change): resizes fit it again. */
  rearm(): void;
  dispose(): void;
}

/** Fits the map once its box has kept a new size for settleMs, and once after a hold (a splitter drag) ends, until the user moves it. */
export function resizeRefit({ width, height, fit, holding, settleMs }: {
  width: number;
  height: number;
  fit: () => void;
  holding: () => boolean;
  settleMs: number;
}): ResizeRefit {
  let size = { width, height };
  let armed = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => clearTimeout(timer);
  const settle = () => {
    cancel();
    timer = setTimeout(() => {
      if (holding()) settle();
      else fit();
    }, settleMs);
  };
  return {
    resized(nextWidth, nextHeight) {
      if (nextWidth === size.width && nextHeight === size.height) return;
      size = { width: nextWidth, height: nextHeight };
      if (armed) settle();
    },
    moved() {
      armed = false;
      cancel();
    },
    rearm() {
      armed = true;
    },
    dispose: cancel,
  };
}
