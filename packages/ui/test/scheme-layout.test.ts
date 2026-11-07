import { describe, expect, it } from 'vitest';
import { layoutReview, layoutScheme, type LaidOut } from '../src/scheme/scheme-layout';

const WIDTH = 232;
const HEIGHT = 72;
const GAP = 48;

const PATHS = [
  'packages/core/src/hook/pre-tool-use.mjs',
  'packages/core/src/gate/hook-route.ts',
  'packages/core/src/gate/hook-gate.ts',
  'packages/core/src/gate/scope.ts',
  'packages/core/src/gate/small-edit-budget.ts',
  'packages/ui/src/standalone.ts',
];
const [ENTRY, ROUTE, GATE, SCOPE, BUDGET, ALONE] = PATHS as [string, string, string, string, string, string];

describe('scheme layout', () => {
  it('places linked parts left to right without overlap', async () => {
    const links = [
      { from: ENTRY, to: ROUTE },
      { from: ROUTE, to: GATE },
      { from: ROUTE, to: SCOPE },
      { from: GATE, to: BUDGET },
      { from: SCOPE, to: BUDGET },
    ];
    const laid = await layoutScheme(PATHS, links);
    const at = (path: string) => {
      const found = laid.parts.find((entry) => entry.path === path);
      if (found === undefined) throw new Error(`no position for ${path}`);
      return found;
    };

    // Every part is placed once, the unlinked one too.
    expect(laid.parts.map((entry) => entry.path).sort()).toEqual([...PATHS].sort());

    // A link points to the right, a layer apart by at least the part width and the gap.
    for (const { from, to } of links) expect(at(to).x - at(from).x).toBeGreaterThanOrEqual(WIDTH + GAP);

    // No two parts overlap, and a gap of 48 px separates parts that share a column.
    for (const [index, one] of laid.parts.entries()) {
      for (const other of laid.parts.slice(index + 1)) {
        const apartX = Math.abs(one.x - other.x) >= WIDTH;
        const apartY = Math.abs(one.y - other.y) >= HEIGHT;
        expect(apartX || apartY, `${one.path} overlaps ${other.path}`).toBe(true);
        if (Math.abs(one.x - other.x) < WIDTH) expect(Math.abs(one.y - other.y)).toBeGreaterThanOrEqual(HEIGHT + GAP);
      }
    }

    // The canvas is as big as what it holds.
    expect(laid.width).toBeGreaterThanOrEqual(Math.max(...laid.parts.map((entry) => entry.x)) + WIDTH);
    expect(laid.height).toBeGreaterThanOrEqual(Math.max(...laid.parts.map((entry) => entry.y)) + HEIGHT);
  });

  it('routes each link from the edge of one part to the edge of the next with straight corners', async () => {
    const links = [
      { from: ENTRY, to: ROUTE },
      { from: ROUTE, to: GATE },
      { from: ROUTE, to: SCOPE },
    ];
    const laid = await layoutScheme([ENTRY, ROUTE, GATE, SCOPE, ALONE], links);
    const at = (path: string) => laid.parts.find((entry) => entry.path === path)!;

    expect(laid.links.map((link) => `${link.from}>${link.to}`).sort()).toEqual(links.map((link) => `${link.from}>${link.to}`).sort());
    for (const link of laid.links) {
      const start = link.points[0]!;
      const end = link.points[link.points.length - 1]!;
      const from = at(link.from);
      const to = at(link.to);
      expect(link.points.length).toBeGreaterThanOrEqual(2);
      expect(Math.abs(start.x - (from.x + WIDTH))).toBeLessThanOrEqual(4);
      expect(start.y).toBeGreaterThanOrEqual(from.y);
      expect(start.y).toBeLessThanOrEqual(from.y + HEIGHT);
      expect(Math.abs(end.x - to.x)).toBeLessThanOrEqual(4);
      expect(end.y).toBeGreaterThanOrEqual(to.y);
      expect(end.y).toBeLessThanOrEqual(to.y + HEIGHT);
      for (const [index, point] of link.points.slice(1).entries()) {
        const before = link.points[index]!;
        expect(Math.min(Math.abs(point.x - before.x), Math.abs(point.y - before.y))).toBeLessThanOrEqual(0.5);
      }
    }
  });

  it('wraps a scheme wider than the room it has into rows, or runs it top to bottom, and leaves one that fits alone', async () => {
    const chain = [ENTRY, ROUTE, GATE, SCOPE, BUDGET, ALONE];
    const links = chain.slice(1).map((to, index) => ({ from: chain[index]!, to }));
    const natural = await layoutScheme(chain, links);
    expect(natural.width).toBeGreaterThan(1500);
    expect(natural.partWidth).toBe(WIDTH);

    const room = 600;
    const fitted = await layoutScheme(chain, links, room);
    expect(fitted.width).toBeLessThanOrEqual(room);
    expect(fitted.height).toBeGreaterThan(natural.height);
    expect(fitted.parts.map((entry) => entry.path).sort()).toEqual([...chain].sort());
    expect(fitted.links).toHaveLength(links.length);
    for (const [index, one] of fitted.parts.entries()) {
      expect(one.x + WIDTH).toBeLessThanOrEqual(fitted.width);
      expect(one.y + HEIGHT).toBeLessThanOrEqual(fitted.height);
      for (const other of fitted.parts.slice(index + 1)) expect(Math.abs(one.x - other.x) >= WIDTH || Math.abs(one.y - other.y) >= HEIGHT, `${one.path} overlaps ${other.path}`).toBe(true);
    }

    // Room to spare changes nothing.
    expect(await layoutScheme(chain, links, natural.width + 100)).toEqual(natural);
  });

  it('narrows the parts, down to 200 px, until two columns fit the room before it falls back to one', async () => {
    // Contract: `partWidth` is the width every part is drawn at: 232 unless the room asks for less, never below 200. A part never reaches past `width`.
    const links = [
      { from: ENTRY, to: ROUTE },
      { from: ROUTE, to: GATE },
      { from: GATE, to: SCOPE },
      { from: GATE, to: BUDGET },
      { from: GATE, to: ALONE },
    ];
    const check = async (room: number) => {
      const laid = await layoutScheme(PATHS, links, room);
      expect(laid.partWidth).toBeGreaterThanOrEqual(200);
      expect(laid.partWidth).toBeLessThanOrEqual(WIDTH);
      expect(laid.width).toBeLessThanOrEqual(room);
      for (const [index, one] of laid.parts.entries()) {
        expect(one.x).toBeGreaterThanOrEqual(0);
        expect(one.x + laid.partWidth, `${one.path} reaches past the canvas`).toBeLessThanOrEqual(laid.width);
        for (const other of laid.parts.slice(index + 1)) expect(Math.abs(one.x - other.x) >= laid.partWidth || Math.abs(one.y - other.y) >= HEIGHT, `${one.path} overlaps ${other.path}`).toBe(true);
      }
      return new Set(laid.parts.map((entry) => entry.x)).size;
    };

    // 507 px: two parts of 217 and the gap between them, side by side.
    expect(await check(507)).toBe(2);
    // 420 px: two columns would be under 200 px each; nothing may reach past the room all the same.
    await check(420);
  });
});

// Contract for link labels: a link may carry a `label` (at most 60 characters). The layout reserves room for it and hands back `labelBox`
// ({ x, y, width, height }, in canvas pixels) on that laid-out link, and null (or nothing) on a link without a label. The box lies within the
// canvas, never over a part or another label, never crossed by another link's line (at least 8 px from it, where a spot that far exists: here it does), and at least 4 px from any arrowhead tip, and at its link: touching the route or within 24 px of it. This holds at the natural width, when the
// scheme wraps into rows and in the single column the narrowest room falls back to.
describe('link labels', () => {
  const LONG = 'asks the budget how many files this task may still touch now';
  const links = [
    { from: ENTRY, to: ROUTE },
    { from: ROUTE, to: GATE, label: LONG },
    { from: ROUTE, to: SCOPE, label: 'asks the budget' },
    { from: GATE, to: BUDGET, label: 'reads the limit' },
    { from: SCOPE, to: BUDGET, label: 'reports touched files' },
  ];
  type Box = { x: number; y: number; width: number; height: number };
  const overlap = (one: Box, other: Box) => one.x < other.x + other.width && other.x < one.x + one.width && one.y < other.y + other.height && other.y < one.y + one.height;
  const gap = (box: Box, point: { x: number; y: number }) => Math.hypot(Math.max(box.x - point.x, 0, point.x - (box.x + box.width)), Math.max(box.y - point.y, 0, point.y - (box.y + box.height)));
  const gapToRoute = (box: Box, points: { x: number; y: number }[]) => {
    let nearest = Infinity;
    for (const [index, end] of points.slice(1).entries()) {
      const start = points[index]!;
      const steps = Math.max(1, Math.ceil(Math.hypot(end.x - start.x, end.y - start.y)));
      for (let step = 0; step <= steps; step++) nearest = Math.min(nearest, gap(box, { x: start.x + ((end.x - start.x) * step) / steps, y: start.y + ((end.y - start.y) * step) / steps }));
    }
    return nearest;
  };

  const expectLabelsClear = (laid: LaidOut, sent: { from: string; to: string; label?: string }[], where: string, apart = 0) => {
    const parts = laid.parts.map((entry): Box => ({ x: entry.x, y: entry.y, width: laid.partWidth, height: HEIGHT }));
    const boxed = laid.links.flatMap((link) => (link.labelBox === null || link.labelBox === undefined ? [] : [{ link, box: link.labelBox as Box }]));

    expect(boxed.map(({ link }) => `${link.from}>${link.to}`).sort(), where).toEqual(sent.filter((link) => link.label !== undefined).map((link) => `${link.from}>${link.to}`).sort());
    for (const [index, { link, box }] of boxed.entries()) {
      const name = `${where}: label of ${link.from}>${link.to}`;
      expect(box.width, name).toBeGreaterThan(0);
      expect(box.height, name).toBeGreaterThan(0);
      expect(box.x >= 0 && box.y >= 0 && box.x + box.width <= laid.width && box.y + box.height <= laid.height, `${name} reaches past the canvas`).toBe(true);
      expect(parts.some((entry) => overlap(box, entry)), `${name} lies over a part`).toBe(false);
      expect(boxed.slice(index + 1).some((other) => overlap(box, other.box)), `${name} lies over another label`).toBe(false);
      expect(gapToRoute(box, link.points), `${name} is away from its link`).toBeLessThanOrEqual(24);
      for (const target of laid.links) expect(gap(box, target.points[target.points.length - 1]!), `${name} is within 4 px of the arrowhead of ${target.from}>${target.to}`).toBeGreaterThanOrEqual(4);
      for (const other of laid.links) {
        if (other === link) continue;
        expect(gapToRoute(box, other.points), `${name} is crossed by the link ${other.from}>${other.to}`).toBeGreaterThan(0);
        expect(gapToRoute(box, other.points), `${name} is within ${apart} px of the link ${other.from}>${other.to}`).toBeGreaterThanOrEqual(apart);
      }
    }
  };

  it('layout reserves space for link labels', async () => {
    expect(LONG).toHaveLength(60);

    for (const room of [undefined, 600, 420]) expectLabelsClear(await layoutScheme([ENTRY, ROUTE, GATE, SCOPE, BUDGET], links, room), links, `room ${room ?? 'natural'}`, 8);
  });

  it('a labelled plan still lays out in two columns when they fit the room', async () => {
    // The A2 plan: six parts, a chain of three and the last one fanning out, a short label on every link, in the 531 px of the default pane.
    const a2 = [
      { from: ENTRY, to: ROUTE, label: 'asks the budget' },
      { from: ROUTE, to: GATE, label: 'hands it on' },
      { from: GATE, to: SCOPE, label: 'reports files' },
      { from: GATE, to: BUDGET, label: 'reads the limit' },
      { from: GATE, to: ALONE, label: 'checks policy' },
    ];

    const laid = await layoutScheme(PATHS, a2, 531);

    expect(new Set(laid.parts.map((entry) => entry.x)).size).toBe(2);
    expect(laid.width).toBeLessThanOrEqual(531);
    expect(laid.partWidth).toBeGreaterThanOrEqual(176);
    for (const [index, one] of laid.parts.entries()) {
      expect(one.x + laid.partWidth, `${one.path} reaches past the canvas`).toBeLessThanOrEqual(laid.width);
      for (const other of laid.parts.slice(index + 1)) expect(Math.abs(one.x - other.x) >= laid.partWidth || Math.abs(one.y - other.y) >= HEIGHT, `${one.path} overlaps ${other.path}`).toBe(true);
    }
    expectLabelsClear(laid, a2, 'room 531', 8);
  });

  it('in the single column every label keeps 8 px from every other link and 4 px from every arrowhead', async () => {
    // A hub fanning out past the part under it: the drops are straight, the two skipping links run in lanes at the side.
    const hub = [
      { from: ENTRY, to: ROUTE },
      { from: ENTRY, to: GATE, label: 'asks the budget' },
      { from: ENTRY, to: SCOPE, label: 'reports touched files' },
    ];

    const laid = await layoutScheme([ENTRY, ROUTE, GATE, SCOPE], hub, 420);

    expect(new Set(laid.parts.map((entry) => entry.x)).size).toBe(1);
    expectLabelsClear(laid, hub, 'room 420', 8);
  });
});

// Contract of the review's own layout: parts nothing links to are a grid, row by row in the order they come (the core's), 16 px apart, as wide
// as the room allows by the same rule as layoutScheme (232 px, down to 200); only the linked parts go through ELK, above the grid, and both
// share one part width and one canvas width. A review with no links is the grid alone and is there at once, not as a promise.
describe('review layout', () => {
  const GRID_GAP = 16;
  const keys = Array.from({ length: 6 }, (_, index) => `packages/core/src/f${index}.ts`);

  it('lays parts nothing links to out as a grid in the order they come, two columns at 531 px', () => {
    const laid = layoutReview(keys, [], 531) as LaidOut;
    expect(laid).not.toBeInstanceOf(Promise);

    expect(laid.parts.map((entry) => entry.path)).toEqual(keys);
    expect(laid.links).toEqual([]);
    const columns = [...new Set(laid.parts.map((entry) => entry.x))].sort((a, b) => a - b);
    const rows = [...new Set(laid.parts.map((entry) => entry.y))].sort((a, b) => a - b);
    expect([columns.length, rows.length]).toEqual([2, 3]);
    // Row by row: the second part is beside the first, the third under it.
    expect(laid.parts.map((entry) => [columns.indexOf(entry.x), rows.indexOf(entry.y)])).toEqual([[0, 0], [1, 0], [0, 1], [1, 1], [0, 2], [1, 2]]);

    // 16 px between parts, the parts as wide as the room lets them be, nothing reaching past the canvas or the room.
    expect(laid.partWidth).toBeGreaterThanOrEqual(200);
    expect(laid.partWidth).toBeLessThanOrEqual(WIDTH);
    expect(columns[1]! - columns[0]! - laid.partWidth).toBe(GRID_GAP);
    expect(rows[1]! - rows[0]! - HEIGHT).toBe(GRID_GAP);
    expect(rows[2]! - rows[1]! - HEIGHT).toBe(GRID_GAP);
    expect(laid.width).toBeLessThanOrEqual(531);
    expect(laid.width).toBeGreaterThanOrEqual(columns[1]! + laid.partWidth);
    // Three rows and the gaps between them, with no more than 16 px of padding around.
    expect(laid.height).toBeGreaterThanOrEqual(rows[2]! + HEIGHT);
    expect(laid.height).toBeLessThanOrEqual(3 * HEIGHT + 2 * GRID_GAP + 2 * 16);
  });

  it('puts the linked parts through the layout and the rest in the grid, under one part width', async () => {
    const [a, b, c, d, e, f] = keys as [string, string, string, string, string, string];
    const links = [{ from: a, to: b }, { from: b, to: c }];
    const pending = layoutReview(keys, links, 900);
    expect(pending).toBeInstanceOf(Promise);
    const laid = await pending;

    expect(laid.parts.map((entry) => entry.path).sort()).toEqual([...keys].sort());
    expect(laid.links.map((link) => `${link.from}>${link.to}`).sort()).toEqual([`${a}>${b}`, `${b}>${c}`]);
    expect(laid.width).toBeLessThanOrEqual(900);
    for (const [index, one] of laid.parts.entries()) {
      expect(one.x + laid.partWidth, `${one.path} reaches past the canvas`).toBeLessThanOrEqual(laid.width);
      expect(one.y + HEIGHT, `${one.path} reaches past the canvas`).toBeLessThanOrEqual(laid.height);
      for (const other of laid.parts.slice(index + 1)) expect(Math.abs(one.x - other.x) >= laid.partWidth || Math.abs(one.y - other.y) >= HEIGHT, `${one.path} overlaps ${other.path}`).toBe(true);
    }
    // The parts nothing links to read row by row in the order they come.
    const at = (path: string) => laid.parts.find((entry) => entry.path === path)!;
    const grid = [d, e, f].map(at);
    expect([...grid].sort((one, other) => one.y - other.y || one.x - other.x).map((entry) => entry.path)).toEqual([d, e, f]);
    // The linked parts are as wide as the grid's: a link runs from the edge of one to the edge of the next.
    expect(Math.abs(laid.links[0]!.points[0]!.x - (at(a).x + laid.partWidth))).toBeLessThanOrEqual(4);
  });
});
