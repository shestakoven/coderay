import ELK, { type ELK as ElkEngine, type ElkNode } from 'elkjs/lib/elk-api.js';
import elkWorkerUrl from 'elkjs/lib/elk-worker.min.js?url';

export const PART_SIZE = { width: 232, height: 72 } as const;
const GAP = 48;
/** Room around the parts for the pins that sit over their corners. */
const PADDING = 12;

export interface LaidOut {
  parts: { path: string; x: number; y: number }[];
  links: { from: string; to: string; points: { x: number; y: number }[] }[];
  width: number;
  height: number;
}

const EMPTY: LaidOut = { parts: [], links: [], width: 0, height: 0 };

let engine: Promise<ElkEngine> | null = null;

function elk(): Promise<ElkEngine> {
  // Outside a browser (the unit tests run in node) there is no Web Worker, so ELK runs in-process there.
  engine ??= import.meta.env.SSR
    ? import('elkjs/lib/elk.bundled.js').then(({ default: InProcess }) => new InProcess())
    : Promise.resolve(new ELK({ workerUrl: elkWorkerUrl }));
  return engine;
}

interface Shape {
  direction: 'RIGHT' | 'DOWN';
  wrap?: { strategy: 'SINGLE_EDGE' | 'MULTI_EDGE'; ratio: number };
}

// Calmest first: rows cut where one link crosses, widest rows first; then the layers top to bottom; last, rows cut across several links,
// which loop round the parts.
const NARROWER: Shape[] = [
  ...[1.6, 1, 0.6, 0.3].map((ratio) => ({ direction: 'RIGHT' as const, wrap: { strategy: 'SINGLE_EDGE' as const, ratio } })),
  { direction: 'DOWN' },
  ...[1.6, 1, 0.5].map((ratio) => ({ direction: 'RIGHT' as const, wrap: { strategy: 'MULTI_EDGE' as const, ratio } })),
];

type Link = { from: string; to: string };

async function layoutOnce(paths: string[], drawn: Link[], { direction, wrap }: Shape): Promise<LaidOut> {
  const result: ElkNode = await (await elk()).layout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': direction,
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.spacing.nodeNode': String(GAP),
      'elk.layered.spacing.nodeNodeBetweenLayers': String(GAP),
      'elk.spacing.componentComponent': String(GAP),
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.padding': `[top=${PADDING},left=${PADDING},bottom=${PADDING},right=${PADDING}]`,
      ...(wrap === undefined ? {} : { 'elk.layered.wrapping.strategy': wrap.strategy, 'elk.aspectRatio': String(wrap.ratio) }),
    },
    children: paths.map((path) => ({ id: path, ...PART_SIZE })),
    edges: drawn.map((link, index) => ({ id: `link-${index}`, sources: [link.from], targets: [link.to] })),
  });
  const placed = new Map((result.children ?? []).map((child) => [child.id, { x: child.x ?? 0, y: child.y ?? 0 }]));
  return {
    parts: paths.map((path) => ({ path, ...(placed.get(path) ?? { x: PADDING, y: PADDING }) })),
    links: (result.edges ?? []).flatMap((edge) => {
      const section = edge.sections?.[0];
      const link = drawn[Number(edge.id.slice('link-'.length))];
      if (section === undefined || link === undefined) return [];
      return [{ ...link, points: [section.startPoint, ...(section.bendPoints ?? []), section.endPoint].map(({ x, y }) => ({ x, y })) }];
    }),
    width: result.width ?? 0,
    height: result.height ?? 0,
  };
}

/**
 * Lays the parts out left to right along their links, 48 px apart, with orthogonal links from the edge of one part to the edge of the next.
 * Given the width there is room for, a scheme wider than that wraps into rows that each read left to right, as lines of text do, or
 * failing that runs top to bottom.
 */
export async function layoutScheme(paths: string[], links: Link[], fit?: number): Promise<LaidOut> {
  if (paths.length === 0) return EMPTY;
  const known = new Set(paths);
  const seen = new Set<string>();
  const drawn = links.filter(({ from, to }) => {
    const key = `${from}\n${to}`;
    if (from === to || !known.has(from) || !known.has(to) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  let best = await layoutOnce(paths, drawn, { direction: 'RIGHT' });
  if (fit === undefined || drawn.length === 0) return best;
  for (const shape of NARROWER) {
    if (best.width <= fit) break;
    const wrapped = await layoutOnce(paths, drawn, shape);
    // Only a column fewer is worth more rows.
    if (wrapped.width <= best.width - (PART_SIZE.width + GAP) / 2) best = wrapped;
  }
  return best;
}
