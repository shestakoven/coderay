/// <reference lib="dom" />
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const css = (name: string): string => readFileSync(fileURLToPath(new URL(`../packages/ui/src/${name}`, import.meta.url)), 'utf8');
const STYLES = ['styles.css', 'shell/shell.css', 'board/board.css'].map(css).join('\n');

const CHEVRON = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5"/></svg>';
const ICON = '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="4"/></svg>';

const sessionHead = (context: string, branch: string): string => `
  <div class="bsess"><header class="bsess-head">
    <button type="button" class="bsess-back">${ICON}Board</button>
    <span class="bsess-slash" aria-hidden="true">/</span>
    <span class="bsess-project">KVARK</span>
    <span class="bsess-slash" aria-hidden="true">/</span>
    <h2 class="bsess-title"><button type="button" class="bsess-title-btn" aria-haspopup="menu"><span class="bsess-title-text">hi</span>${CHEVRON}</button></h2>
    <span class="bchip idle bsess-chip"><span class="bdot idle" aria-hidden="true"></span>Idle</span>
    <div class="bsess-right">
      <div class="bsess-meta">
        <span>Claude</span>
        <button type="button" class="bsess-account" aria-haspopup="menu"><span class="bsess-account-name">me@example.com</span>${CHEVRON}</button>
        <span class="bsess-slot bsess-slot-context"><span class="bctx"><span class="bctx-bar high"><span class="bctx-fill" style="width:100%"></span></span>${context}</span></span>
        <span class="bsess-slot bsess-slot-branch"><span class="bsess-branch"><svg width="12" height="12" aria-hidden="true"></svg><span class="bmono">${branch}</span></span></span>
      </div>
      <button type="button" class="bsess-toggle" aria-pressed="false">${ICON}Scheme</button>
    </div>
  </header></div>`;

const projectHead = (hidden = false): string => `
  <header class="pb-head"${hidden ? ' hidden' : ''}>
    <div class="pb-title"><h1 class="pb-name">KVARK</h1><span class="pb-branch"><span class="pb-mono">main</span></span></div>
    <div class="pb-views" role="tablist" aria-label="Project view">
      <button type="button" role="tab" aria-selected="true" class="pb-view">Board</button>
      <button type="button" role="tab" aria-selected="false" class="pb-view">Plans</button>
    </div>
  </header>`;

async function load(page: Page, body: string, width = 1440): Promise<void> {
  await page.setViewportSize({ width, height: 800 });
  await page.setContent(`<style>${STYLES}</style><body style="margin:0">${body}</body>`);
}

interface Hit { control: string; drag: string | null }

// Electron hit-tests window drag regions natively, from layout and in document order: a later no-drag cuts into an earlier drag.
// `drag` is the element whose drag region holds the point, or null.
async function dragAt(page: Page, head: string, controls: string): Promise<{ strip: string | null; controls: Hit[] }> {
  return page.evaluate(([headSelector, controlSelector]) => {
    const regions = [...document.querySelectorAll('*')].flatMap((element) => {
      const mode = getComputedStyle(element).getPropertyValue('-webkit-app-region');
      const name = `${element.closest('.pboard.away') ? 'away ' : ''}${element.tagName.toLowerCase()}.${[...element.classList].join('.')}`;
      return mode === 'drag' || mode === 'no-drag' ? [...element.getClientRects()].map((rect) => ({ owner: mode === 'drag' ? name : null, rect })) : [];
    });
    const at = (x: number, y: number): string | null => regions.reduce<string | null>((inside, { owner, rect }) => (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom ? owner : inside), null);
    const box = document.querySelector(headSelector)!.getBoundingClientRect();
    return {
      strip: at(box.left + 6, box.top + box.height / 2),
      controls: [...document.querySelectorAll(`${headSelector} :is(${controlSelector})`)].map((element) => {
        const rect = element.getBoundingClientRect();
        return { control: element.textContent?.trim() ?? '', drag: at(rect.left + rect.width / 2, rect.top + rect.height / 2) };
      }),
    };
  }, [head, controls] as const);
}

const CONTROLS = 'button, [role="tab"], input, a';

test('the session header is a window drag strip and its buttons are not', async ({ page }) => {
  await load(page, `<div class="pboard">${projectHead(true)}${sessionHead('42% context', 'main')}</div>`);
  const found = await dragAt(page, '.bsess-head', CONTROLS);
  expect(found.strip).toBe('header.bsess-head');
  expect(found.controls.map((hit) => hit.control)).toEqual(['Board', 'hi', 'me@example.com', 'Scheme']);
  expect(found.controls.filter((hit) => hit.drag !== null)).toEqual([]);
});

test('the project header is a window drag strip and its tabs are not', async ({ page }) => {
  await load(page, `<div class="pboard">${projectHead()}</div>`);
  const found = await dragAt(page, '.pb-head', CONTROLS);
  expect(found.strip).toBe('header.pb-head');
  expect(found.controls.map((hit) => hit.control)).toEqual(['Board', 'Plans']);
  expect(found.controls.filter((hit) => hit.drag !== null)).toEqual([]);
});

test('a project that is not shown owns no drag region, whichever header it has', async ({ page }) => {
  await load(page, `<div class="pboard away">${projectHead()}${sessionHead('42% context', 'main')}</div>`);
  expect((await dragAt(page, '.away .pb-head', CONTROLS)).strip).toBeNull();
  expect((await dragAt(page, '.away .bsess-head', CONTROLS)).strip).toBeNull();
});

interface Layout { clipped: string[]; gaps: number[]; row: number }

// What is drawn: a slot is its content, not its box. A gap is only measured between neighbours on one row.
async function layout(page: Page): Promise<Layout> {
  return page.evaluate(() => {
    const head = document.querySelector('.bsess-head') as HTMLElement;
    const headBox = head.getBoundingClientRect();
    const clipped: string[] = [];
    for (const element of head.querySelectorAll<HTMLElement>('*')) {
      const rect = element.getBoundingClientRect();
      if (rect.width === 0) continue;
      const name = `${element.tagName.toLowerCase()}.${[...element.classList].join('.')} "${(element.textContent ?? '').trim()}"`;
      if (rect.right > headBox.right + 0.5 || rect.left < headBox.left - 0.5) clipped.push(`${name} leaves the header`);
      for (let ancestor = element.parentElement; ancestor && ancestor !== head.parentElement; ancestor = ancestor.parentElement) {
        if (getComputedStyle(ancestor).overflowX === 'visible') continue;
        const box = ancestor.getBoundingClientRect();
        if (rect.right > box.right + 0.5 || rect.left < box.left - 0.5) clipped.push(`${name} is cut by ${ancestor.className}`);
      }
      if (['hidden', 'clip'].includes(getComputedStyle(element).overflowX) && element.scrollWidth > element.clientWidth + 1) clipped.push(`${name} is cut by its own box`);
    }
    const drawn = (element: Element): DOMRect | null => (element.classList.contains('bsess-slot') ? (element.firstElementChild?.getBoundingClientRect() ?? null) : element.getBoundingClientRect());
    const items = [...document.querySelectorAll('.bsess-meta > *, .bsess-toggle')].map(drawn).filter((rect): rect is DOMRect => rect !== null && rect.width > 0);
    const gaps: number[] = [];
    items.forEach((rect, index) => {
      const previous = items[index - 1];
      if (previous && Math.abs(rect.top + rect.height / 2 - (previous.top + previous.height / 2)) < 6) gaps.push(Math.round((rect.left - previous.right) * 10) / 10);
    });
    return { clipped, gaps, row: items.length };
  });
}

for (const width of [1440, 900]) {
  test(`the session header clips nothing and spaces its items evenly at ${width}px`, async ({ page }) => {
    // The window less the 240px project sidebar is what the board gets.
    await load(page, `<div style="width:${width - 240}px; margin-left:240px">${sessionHead('100% context', 'main')}</div>`, width);
    const found = await layout(page);
    expect.soft(found.clipped).toEqual([]);
    expect(found.gaps.length).toBeGreaterThan(1);
    expect(Math.max(...found.gaps) - Math.min(...found.gaps), `gaps ${found.gaps.join(', ')}`).toBeLessThanOrEqual(1);
  });
}
