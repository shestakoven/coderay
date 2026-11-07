import ELK, { type ELK as ElkEngine, type ElkNode } from 'elkjs/lib/elk-api.js';
import elkWorkerUrl from 'elkjs/lib/elk-worker.min.js?url';

export const PART_SIZE = { width: 232, height: 72 } as const;
/** How narrow a part may get to fit the room before the scheme takes another shape. */
export const MIN_PART_WIDTH = 200;
// A plan with labels gives its parts up to this much more before it stands in one column: its labels need wider gaps.
const MIN_LABELLED_PART_WIDTH = 176;
const GAP = 48;
/** Room around the parts for the pins that sit over their corners. */
const PADDING = 12;

export interface LabelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LaidOut {
  parts: { path: string; x: number; y: number }[];
  links: { from: string; to: string; points: { x: number; y: number }[]; labelBox?: LabelBox | null }[];
  width: number;
  height: number;
  /** The width every part is drawn at. */
  partWidth: number;
}

const EMPTY: LaidOut = { parts: [], links: [], width: 0, height: 0, partWidth: PART_SIZE.width };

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
  wrap?: { ratio: number };
}

const PLAIN: Shape = { direction: 'RIGHT' };

// Calmest first: rows cut where one link crosses, widest rows first; then the layers top to bottom. A single column comes last.
const NARROWER: Shape[] = [...[1.6, 1, 0.6, 0.3].map((ratio) => ({ direction: 'RIGHT' as const, wrap: { ratio } })), { direction: 'DOWN' }];

type Link = { from: string; to: string; label?: string | null };

const LABEL_HEIGHT = 18;
const LABEL_PAD = 7;
// A label stands this far from its line, beside the vertical segments the layout draws itself.
const LABEL_OFFSET = 6;

let measure: ((text: string) => number) | null | undefined;

function textWidth(text: string): number {
  if (measure === undefined) {
    const context = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
    if (context === null) measure = null;
    else {
      const family = getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim() || 'system-ui, sans-serif';
      context.font = `11px ${family}`;
      measure = (line) => context.measureText(line).width;
    }
  }
  return measure === null ? text.length * 5.6 : measure(text);
}

function labelSize(text: string): { width: number; height: number } {
  return { width: Math.ceil(textWidth(text)) + 2 * LABEL_PAD, height: LABEL_HEIGHT };
}

// In a single column the links that skip a part run in lanes at its right, this far from the parts and from each other.
const LANE_OFFSET = 14;
const LANE_GAP = 10;

/** The parts in the order their links run (the plan's order where it leaves a choice), one under the other. */
function columnOf(paths: string[], drawn: Link[], partWidth: number): LaidOut {
  const order: string[] = [];
  const placed = new Set<string>();
  const incoming = new Map(paths.map((path) => [path, drawn.filter((link) => link.to === path).length]));
  while (order.length < paths.length) {
    // A cycle leaves no part without links in: the plan's first one left breaks it.
    const next = paths.find((path) => !placed.has(path) && incoming.get(path) === 0) ?? paths.find((path) => !placed.has(path))!;
    order.push(next);
    placed.add(next);
    for (const link of drawn) if (link.from === next) incoming.set(link.to, (incoming.get(link.to) ?? 1) - 1);
  }
  const row = new Map(order.map((path, index) => [path, index]));
  const top = (path: string) => PADDING + row.get(path)! * (PART_SIZE.height + GAP);
  const right = PADDING + partWidth;
  const middle = PADDING + partWidth / 2;

  // Links to the part right below drop straight down; the others take the first lane free over the rows they span.
  const lanes: [number, number][][] = [];
  const laneOf = new Map<Link, number>();
  const skipping = drawn.filter((link) => row.get(link.to)! !== row.get(link.from)! + 1);
  const span = (link: Link): [number, number] => [Math.min(row.get(link.from)!, row.get(link.to)!), Math.max(row.get(link.from)!, row.get(link.to)!)];
  for (const link of [...skipping].sort((a, b) => (span(a)[1] - span(a)[0]) - (span(b)[1] - span(b)[0]))) {
    const [from, to] = span(link);
    let lane = lanes.findIndex((taken) => taken.every(([start, end]) => end < from || start > to));
    if (lane === -1) lane = lanes.push([]) - 1;
    lanes[lane]!.push([from, to]);
    laneOf.set(link, lane);
  }
  // A label sits right of its line: a drop's in the gap below the part, a lane's halfway along it. Lanes keep clear of the labels at their left.
  const size = new Map(drawn.flatMap((link) => (link.label ? [[link, labelSize(link.label)] as const] : [])));
  const dropsEnd = Math.max(right, ...drawn.filter((link) => !laneOf.has(link) && size.has(link)).map((link) => middle + LABEL_OFFSET + size.get(link)!.width));
  const laneX: number[] = [];
  for (const [lane] of lanes.entries()) {
    const inner = lane === 0 ? dropsEnd + LANE_OFFSET - LANE_GAP : laneX[lane - 1]!;
    const widest = Math.max(0, ...skipping.filter((link) => laneOf.get(link) === lane - 1 && size.has(link)).map((link) => LABEL_OFFSET + size.get(link)!.width + LINE_CLEAR));
    laneX.push(inner + Math.max(LANE_GAP, widest));
  }
  const lastLane = lanes.length - 1;
  const outer = lanes.length === 0 ? dropsEnd : laneX[lastLane]! + Math.max(0, ...skipping.filter((link) => laneOf.get(link) === lastLane && size.has(link)).map((link) => LABEL_OFFSET + size.get(link)!.width));
  // Each part spreads the lane links on its right edge along its height.
  const ends = new Map<string, Link[]>();
  for (const link of skipping) for (const path of [link.from, link.to]) ends.set(path, [...(ends.get(path) ?? []), link]);
  const endY = (path: string, link: Link) => {
    const at = ends.get(path)!;
    return top(path) + (PART_SIZE.height * (at.indexOf(link) + 1)) / (at.length + 1);
  };

  // Lane stubs run inside the rows, so a lane's label sits in the middle gap it passes.
  const gapMiddle = (link: Link) => {
    const [first, last] = span(link);
    return top(order[first + Math.floor((last - first - 1) / 2) + 1]!) - GAP / 2;
  };
  const boxAt = (link: Link, x: number, y: number): LabelBox | null => {
    const box = size.get(link);
    return box === undefined ? null : { x: x + LABEL_OFFSET, y: Math.round(y - box.height / 2), ...box };
  };

  return {
    parts: paths.map((path) => ({ path, x: PADDING, y: top(path) })),
    links: drawn.map((link) => {
      if (!laneOf.has(link)) {
        const end = top(link.to);
        return { ...link, points: [{ x: middle, y: top(link.from) + PART_SIZE.height }, { x: middle, y: end }], labelBox: boxAt(link, middle, end - GAP / 2) };
      }
      const x = laneX[laneOf.get(link)!]!;
      const from = endY(link.from, link);
      const to = endY(link.to, link);
      return { ...link, points: [{ x: right, y: from }, { x, y: from }, { x, y: to }, { x: right, y: to }], labelBox: boxAt(link, x, gapMiddle(link)) };
    }),
    width: outer + PADDING,
    height: PADDING * 2 + paths.length * PART_SIZE.height + (paths.length - 1) * GAP,
    partWidth,
  };
}

async function elkOnce(paths: string[], drawn: Link[], { direction, wrap }: Shape, partWidth: number, between: number): Promise<LaidOut> {
  const result: ElkNode = await (await elk()).layout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': direction,
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.spacing.nodeNode': String(GAP),
      'elk.layered.spacing.nodeNodeBetweenLayers': String(between),
      // Layers held apart for labels give the lines that bend round them less room, so the labelled scheme still fits.
      ...(between === GAP ? {} : { 'elk.layered.spacing.edgeNodeBetweenLayers': '4' }),
      'elk.spacing.componentComponent': String(GAP),
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.padding': `[top=${PADDING},left=${PADDING},bottom=${PADDING},right=${PADDING}]`,
      ...(wrap === undefined ? {} : { 'elk.layered.wrapping.strategy': 'SINGLE_EDGE', 'elk.aspectRatio': String(wrap.ratio) }),
    },
    children: paths.map((path) => ({ id: path, width: partWidth, height: PART_SIZE.height })),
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
    partWidth,
  };
}

// A label stands clear of parts and other labels by this much, this far from its own line, and as far as it can from the other lines.
const LABEL_CLEAR = 2;
const LABEL_GAP = 3;
const LINE_CLEAR = 8;
// No label comes this close to an arrow's tip, and one that would sit at the arrow sits an arrowhead's length back from it.
const TIP_CLEAR = 4;
const ARROWHEAD = 8;

type Point = { x: number; y: number };
type Segment = readonly [Point, Point];

const boxesMeet = (one: LabelBox, other: LabelBox, clear: number) =>
  one.x < other.x + other.width + clear && other.x < one.x + one.width + clear && one.y < other.y + other.height + clear && other.y < one.y + one.height + clear;

/** Whether the straight segment from `a` to `b` (level or upright, as the layout draws them) comes within `clear` of the box. */
function segmentMeets([a, b]: Segment, box: LabelBox, clear: number): boolean {
  return Math.max(a.x, b.x) > box.x - clear && Math.min(a.x, b.x) < box.x + box.width + clear && Math.max(a.y, b.y) > box.y - clear && Math.min(a.y, b.y) < box.y + box.height + clear;
}

/** Where a label may go along a segment: above or below a level one, right or left of an upright one, every few pixels along it. */
function* spotsAlong([a, b]: Segment, width: number, height: number): Iterable<LabelBox> {
  const level = Math.abs(a.y - b.y) < Math.abs(a.x - b.x);
  const length = level ? Math.abs(b.x - a.x) : Math.abs(b.y - a.y);
  const step = Math.max(6, length / 24);
  // From the middle outwards, so a label that only just fits a gap is tried where it fits.
  const offsets = [0];
  for (let offset = step; offset <= length / 2; offset += step) offsets.push(-offset, offset);
  for (const offset of offsets) {
    const t = length === 0 ? 0.5 : 0.5 + offset / length;
    const x = a.x + (b.x - a.x) * t;
    const y = a.y + (b.y - a.y) * t;
    if (level) {
      yield { x: Math.round(x - width / 2), y: Math.round(y - LABEL_GAP - height), width, height };
      yield { x: Math.round(x - width / 2), y: Math.round(y + LABEL_GAP), width, height };
    } else {
      yield { x: Math.round(x + LABEL_GAP + 1), y: Math.round(y - height / 2), width, height };
      yield { x: Math.round(x - LABEL_GAP - 1 - width), y: Math.round(y - height / 2), width, height };
    }
  }
}

/**
 * Each label, the widest first, at the spot along its link nearest the arrow's end (or, the second time, nearest the middle of its longest
 * segment) that keeps clear of the parts, the labels already placed and, by `lineClear`, the other links' lines. Null when a label has no spot.
 */
function placeLabels(laid: LaidOut, prefer: 'end' | 'middle', lineClear: number): LaidOut | null {
  const parts = laid.parts.map((part): LabelBox => ({ x: part.x, y: part.y, width: laid.partWidth, height: PART_SIZE.height }));
  const lines: Segment[][] = laid.links.map((link) => link.points.slice(1).map((end, index): Segment => [link.points[index]!, end]));
  const labelOf = (index: number) => (laid.links[index] as Link).label;
  const tips = laid.links.map((link) => link.points[link.points.length - 1]!);
  const boxes: LabelBox[] = [];
  const placed = new Map<number, LabelBox>();
  const order = laid.links.map((_, index) => index).filter((index) => labelOf(index));
  order.sort((one, other) => labelSize(labelOf(other)!).width - labelSize(labelOf(one)!).width);
  for (const index of order) {
    const { width, height } = labelSize(labelOf(index)!);
    const points = laid.links[index]!.points;
    const tip = points[points.length - 1]!;
    const before = points[points.length - 2]!;
    const run = Math.hypot(tip.x - before.x, tip.y - before.y) || 1;
    const back = Math.min(ARROWHEAD, run) / run;
    const end = { x: tip.x + (before.x - tip.x) * back, y: tip.y + (before.y - tip.y) * back };
    const near = (box: LabelBox) => Math.hypot(box.x + width / 2 - end.x, box.y + height / 2 - end.y);
    const ranked = [...lines[index]!].sort(([a, b], [c, d]) => Math.hypot(d.x - c.x, d.y - c.y) - Math.hypot(b.x - a.x, b.y - a.y));
    const spots = ranked.flatMap((segment) => {
      const [a, b] = segment;
      const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const off = (box: LabelBox) => Math.hypot(box.x + width / 2 - middle.x, box.y + height / 2 - middle.y);
      return [...spotsAlong(segment, width, height)].sort((one, other) => off(one) - off(other));
    });
    if (prefer === 'end') spots.sort((one, other) => near(one) - near(other));
    const fits = (box: LabelBox) =>
      box.x >= 0 && box.y >= 0 && box.x + width <= laid.width && box.y + height <= laid.height
      && !parts.some((part) => boxesMeet(box, part, LABEL_CLEAR))
      && !boxes.some((other) => boxesMeet(box, other, LABEL_CLEAR))
      && !tips.some((point) => Math.hypot(Math.max(box.x - point.x, 0, point.x - box.x - width), Math.max(box.y - point.y, 0, point.y - box.y - height)) < TIP_CLEAR)
      && !lines.some((segments, other) => other !== index && segments.some((segment) => segmentMeets(segment, box, lineClear)));
    const found = spots.find(fits);
    if (found === undefined) return null;
    boxes.push(found);
    placed.set(index, found);
  }
  return { ...laid, links: laid.links.map((link, index) => ({ ...link, labelBox: placed.get(index) ?? null })) };
}

/**
 * One ELK layout with its labels placed: 8 px from the other lines if any arrangement allows it, at the layers ELK chose or held apart far
 * enough for the widest label, else 2 px. Null when no arrangement holds them all.
 */
async function layoutOnce(paths: string[], drawn: Link[], shape: Shape, partWidth: number): Promise<LaidOut | null> {
  const plain = await elkOnce(paths, drawn, shape, partWidth, GAP);
  if (!drawn.some((link) => link.label)) return plain;
  const widest = Math.max(...drawn.map((link) => (link.label ? labelSize(link.label).width : 0)));
  const between = widest + 2 * (LABEL_CLEAR + 1);
  const place = (laid: LaidOut, lineClear: number) => placeLabels(laid, 'end', lineClear) ?? placeLabels(laid, 'middle', lineClear);
  const tight = place(plain, LINE_CLEAR);
  if (tight !== null || between <= GAP) return tight ?? place(plain, LABEL_CLEAR);
  const apart = await elkOnce(paths, drawn, shape, partWidth, between);
  return place(apart, LINE_CLEAR) ?? place(plain, LABEL_CLEAR) ?? place(apart, LABEL_CLEAR);
}

/**
 * Lays the parts out left to right along their links, 48 px apart, with orthogonal links from the edge of one part to the edge of the next.
 * Given the width there is room for, a wider scheme first narrows its parts, down to 200 px; then it wraps into rows that each read left to
 * right, as lines of text do, runs top to bottom, or stands in one column. When nothing fits, the narrowest shape is kept and the canvas
 * scrolls.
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
  const at = (shape: Shape, partWidth: number) => layoutOnce(paths, drawn, shape, partWidth);
  const minWidth = drawn.some((link) => link.label) ? MIN_LABELLED_PART_WIDTH : MIN_PART_WIDTH;
  const natural = await at(PLAIN, PART_SIZE.width);
  if (natural !== null && (fit === undefined || natural.width <= fit)) return natural;
  if (fit === undefined) return columnOf(paths, drawn, PART_SIZE.width);
  let best: LaidOut | null = null;
  for (const shape of drawn.length === 0 ? [PLAIN] : [PLAIN, ...NARROWER]) {
    const wide = shape === PLAIN ? natural : await at(shape, PART_SIZE.width);
    if (wide !== null && wide.width <= fit) return wide;
    const narrow = await at(shape, minWidth);
    if (narrow === null) continue;
    if (narrow.width <= fit) {
      // Each column gives up the same width as its parts narrow: the widest parts that fit follow from the two layouts.
      const columns = wide === null ? 0 : (wide.width - narrow.width) / (PART_SIZE.width - minWidth);
      const partWidth = wide !== null && columns > 0 ? Math.floor(PART_SIZE.width - (wide.width - fit) / columns) : minWidth;
      if (partWidth > minWidth) {
        const between = await at(shape, partWidth);
        if (between !== null && between.width <= fit) return between;
      }
      return narrow;
    }
    // Only a column fewer is worth more rows.
    if (best === null || narrow.width <= best.width - (MIN_PART_WIDTH + GAP) / 2) best = narrow;
  }
  const column = columnOf(paths, drawn, PART_SIZE.width);
  const partWidth = Math.min(PART_SIZE.width, Math.max(MIN_PART_WIDTH, PART_SIZE.width - (column.width - fit)));
  const narrowest = partWidth === PART_SIZE.width ? column : columnOf(paths, drawn, partWidth);
  return best !== null && best.width < narrowest.width ? best : narrowest;
}

// A review's parts that nothing links to sit this far apart, as a list of cards does.
const GRID_GAP = 16;

/** Parts in rows, left to right, top down from `top`, in the order they come; as many columns at `partWidth` as `room` holds. */
function gridOf(paths: string[], partWidth: number, room: number, top: number): LaidOut {
  const columns = Math.max(1, Math.min(paths.length, Math.floor((room - 2 * PADDING + GRID_GAP) / (partWidth + GRID_GAP))));
  const rows = Math.ceil(paths.length / columns);
  return {
    parts: paths.map((path, index) => ({ path, x: PADDING + (index % columns) * (partWidth + GRID_GAP), y: top + Math.floor(index / columns) * (PART_SIZE.height + GRID_GAP) })),
    links: [],
    width: 2 * PADDING + columns * partWidth + (columns - 1) * GRID_GAP,
    height: rows === 0 ? 0 : top + rows * PART_SIZE.height + (rows - 1) * GRID_GAP + PADDING,
    partWidth,
  };
}

/** The widest part, down to 200 px, that lets the most columns of a grid fit the room: two columns of 232 px when the room is not known. */
function gridWidth(count: number, fit: number | undefined): { partWidth: number; room: number } {
  if (fit === undefined) return { partWidth: PART_SIZE.width, room: 2 * PADDING + 2 * PART_SIZE.width + GRID_GAP };
  const columns = Math.max(1, Math.min(count, Math.floor((fit - 2 * PADDING + GRID_GAP) / (MIN_PART_WIDTH + GRID_GAP))));
  const partWidth = Math.min(PART_SIZE.width, Math.max(MIN_PART_WIDTH, Math.floor((fit - 2 * PADDING - (columns - 1) * GRID_GAP) / columns)));
  return { partWidth, room: fit };
}

/**
 * A review's layout: the parts nothing links to are a grid in the order they come, 16 px apart; only the linked parts go through ELK, above
 * the grid, and both share one part width. Without links the grid is returned at once.
 */
export function layoutReview(paths: string[], links: Link[], fit?: number): LaidOut | Promise<LaidOut> {
  const known = new Set(paths);
  const drawn = links.filter(({ from, to }) => from !== to && known.has(from) && known.has(to));
  const linked = new Set(drawn.flatMap(({ from, to }) => [from, to]));
  const loose = paths.filter((path) => !linked.has(path));
  if (linked.size === 0) {
    const { partWidth, room } = gridWidth(paths.length, fit);
    return gridOf(paths, partWidth, room, PADDING);
  }
  return layoutScheme(paths.filter((path) => linked.has(path)), drawn, fit).then((graph) => {
    const room = Math.max(graph.width, fit ?? graph.width);
    const grid = gridOf(loose, graph.partWidth, room, graph.height + GRID_GAP - PADDING);
    const at = new Map([...graph.parts, ...grid.parts].map((part) => [part.path, part]));
    return {
      parts: paths.map((path) => at.get(path)!),
      links: graph.links,
      width: Math.max(graph.width, loose.length === 0 ? 0 : grid.width),
      height: loose.length === 0 ? graph.height : grid.height,
      partWidth: graph.partWidth,
    };
  });
}
