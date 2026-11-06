/// <reference lib="dom" />
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const CSS = readFileSync(fileURLToPath(new URL('../packages/ui/src/board/board.css', import.meta.url)), 'utf8');
const ITEMS = ['Claude · Haiku 4.5', '42% context', 'feat/session-board', 'Work account', '3 files changed', 'CodeRay tools not connected'];

// The dots between meta items are drawn by the stylesheet, so only a browser can say where they land.
test('the meta line wraps without a dot at the end of a line or at the start of one', async ({ page }) => {
  await page.setContent(`<style>${CSS}</style><div id="box"><div class="bcard-meta"><div class="bcard-meta-row">${ITEMS.map((text) => `<span>${text}</span>`).join('')}</div></div></div>`);
  const problems: string[] = [];
  let lines = 0;
  for (const width of [120, 170, 220, 300, 520]) {
    const found = await page.evaluate((box) => {
      const host = document.getElementById('box') as HTMLElement;
      host.style.width = `${box}px`;
      const meta = document.querySelector('.bcard-meta') as HTMLElement;
      const clip = meta.getBoundingClientRect();
      const items = [...document.querySelectorAll<HTMLElement>('.bcard-meta-row > *')];
      const out: string[] = [];
      if (getComputedStyle(meta).overflowX !== 'hidden') out.push(`${box}px: the meta box does not clip the dot of a line's first item`);
      let starts = 0;
      items.forEach((item, index) => {
        const rect = item.getBoundingClientRect();
        const previous = index > 0 ? items[index - 1]!.getBoundingClientRect() : null;
        const dot = getComputedStyle(item, '::before');
        const dotLeft = rect.left + parseFloat(dot.left);
        const dotRight = dotLeft + parseFloat(dot.width);
        const startsLine = previous === null || rect.top > previous.top + 1;
        if (startsLine) starts += 1;
        const hidden = dotRight <= clip.left;
        if (startsLine && !hidden) out.push(`${box}px: "${item.textContent}" starts a line with its dot showing`);
        if (!startsLine && (hidden || dotLeft < previous!.right)) out.push(`${box}px: "${item.textContent}" has no dot between it and the item before`);
        if (rect.right > clip.right + 1) out.push(`${box}px: "${item.textContent}" sticks out of the card`);
      });
      return { out, starts };
    }, width);
    problems.push(...found.out);
    lines = Math.max(lines, found.starts);
  }
  expect(problems).toEqual([]);
  expect(lines, 'at least one width wraps').toBeGreaterThan(2);
});
