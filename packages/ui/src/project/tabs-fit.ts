export const TAB = { full: 126, compact: 38, active: 150, overflow: 56, gap: 2 } as const;

export interface TabSizes {
  full: number;
  compact: number;
  active: number;
  overflow: number;
  gap: number;
}

// The top bar's tabs keep their letter and name down to the minimum width, so they never go compact: they shrink, then spill into the menu.
export const BAR_TAB: TabSizes = { full: 96, compact: 96, active: 96, overflow: 56, gap: 2 };

export interface TabFit {
  mode: 'full' | 'compact' | 'overflow';
  // Indexes of tabs that stay in the bar; the rest go to the overflow menu.
  visible: number[];
  hidden: number[];
}

// Tabs shrink to their minimum first, then collapse to a letter, then spill into a menu. The shown tab never leaves the bar.
export function fitTabs(count: number, activeIndex: number, available: number, size: TabSizes = TAB): TabFit {
  const all = Array.from({ length: count }, (_, index) => index);
  if (count * (size.full + size.gap) - size.gap <= available) return { mode: 'full', visible: all, hidden: [] };
  if (size.active + (count - 1) * (size.compact + size.gap) <= available) return { mode: 'compact', visible: all, hidden: [] };
  const room = Math.max(0, Math.floor((available - size.overflow - size.active - size.gap) / (size.compact + size.gap)));
  const others = all.filter((index) => index !== activeIndex);
  const kept = new Set(others.slice(0, room));
  const visible = all.filter((index) => index === activeIndex || kept.has(index));
  return { mode: 'overflow', visible, hidden: all.filter((index) => !visible.includes(index)) };
}
