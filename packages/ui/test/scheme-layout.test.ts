import { describe, expect, it } from 'vitest';
import { layoutScheme } from '../src/scheme/scheme-layout';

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
