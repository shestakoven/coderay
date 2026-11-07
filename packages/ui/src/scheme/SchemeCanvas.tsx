import { useId, type ReactNode } from 'react';
import type { LaidOut } from './scheme-layout';

/** How a link is drawn: found in the code, only claimed by the agent, or pointing at a file that is not in the code. */
export type LinkTone = 'code' | 'claim' | 'missing';

export interface SchemeCanvasProps {
  laid: LaidOut;
  tone: (from: string, to: string) => LinkTone;
  /** The words a link carries, drawn in the box the layout keeps for them. */
  labelOf?: (from: string, to: string) => string | null;
  /** Names the scheme for a screen reader. */
  label: string;
  renderPart: (path: string) => ReactNode;
}

// The arrowhead is 8 px long and centred on the line's end: the line stops this short of the part so the tip touches its edge.
const HEAD = 4;

function pathOf(points: { x: number; y: number }[]): string {
  const drawn = points.map((point) => ({ ...point }));
  const end = drawn[drawn.length - 1];
  const before = drawn[drawn.length - 2];
  if (end && before) {
    const length = Math.hypot(end.x - before.x, end.y - before.y);
    if (length > HEAD) {
      end.x -= ((end.x - before.x) / length) * HEAD;
      end.y -= ((end.y - before.y) / length) * HEAD;
    }
  }
  return drawn.map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x} ${point.y}`).join(' ');
}

/** The parts where the layout put them and the links between them, in a box as big as the scheme; the box scrolls in its own frame. */
export function SchemeCanvas({ laid, tone, labelOf, label, renderPart }: SchemeCanvasProps) {
  const id = useId().replace(/[^\w-]/g, '');
  const arrow = `${id}-arrow`;
  const missingArrow = `${id}-arrow-missing`;
  return (
    <div className="scanvas-frame">
      <div className="scanvas" role="group" aria-label={label} style={{ width: laid.width, height: laid.height }}>
        <svg className="scanvas-links" width={laid.width} height={laid.height} aria-hidden="true">
          <defs>
            <marker id={arrow} className="slink-head" viewBox="0 0 4 4" markerWidth="4" markerHeight="4" refX="2" refY="2" orient="auto">
              <path d="M0 0 L4 2 L0 4 Z" />
            </marker>
            <marker id={missingArrow} className="slink-head missing" viewBox="0 0 4 4" markerWidth="4" markerHeight="4" refX="2" refY="2" orient="auto">
              <path d="M0 0 L4 2 L0 4 Z" />
            </marker>
          </defs>
          {laid.links.map((link) => {
            const kind = tone(link.from, link.to);
            const d = pathOf(link.points);
            const box = link.labelBox ?? null;
            const words = box === null ? null : (labelOf?.(link.from, link.to) ?? null);
            return (
              <g key={`${link.from}\n${link.to}`} className={`slink ${kind}`}>
                {kind !== 'code' && <title>agent's claim</title>}
                {kind !== 'code' && <path className="slink-hit" d={d} />}
                <path className="slink-line" d={d} markerEnd={`url(#${kind === 'missing' ? missingArrow : arrow})`} />
                {box !== null && words !== null && (
                  <g className="slabel">
                    <rect x={box.x} y={box.y} width={box.width} height={box.height} rx={box.height / 2} />
                    <text x={box.x + box.width / 2} y={box.y + box.height / 2}>{words}</text>
                  </g>
                )}
              </g>
            );
          })}
        </svg>
        {laid.parts.map((part) => (
          <div key={part.path} className="scanvas-part" style={{ left: part.x, top: part.y, width: laid.partWidth }}>
            {renderPart(part.path)}
          </div>
        ))}
      </div>
    </div>
  );
}
