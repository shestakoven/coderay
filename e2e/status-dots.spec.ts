/// <reference lib="dom" />
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const read = (relative: string): string => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const CSS = [read('../packages/ui/src/styles.css'), read('../packages/ui/src/board/board.css'), read('../packages/ui/src/shell/shell.css')].join('\n');

const BDOT_STATES = ['needs-you', 'working', 'unread', 'idle', 'stopped', 'failed', 'warn', 'plan'];
const BCOL_DOT_STATES = ['', 'needs-you', 'working'];
const PTOP_DOT_STATES = ['working', 'error', 'failed', 'unread', 'attention'];

interface Dot { label: string; markup: string }

const dots: Dot[] = [
  ...BDOT_STATES.map((state) => ({ label: `.bdot.${state}`, markup: `<span class="bdot ${state}"></span>` })),
  ...BCOL_DOT_STATES.map((state) => ({ label: state ? `.bcol-dot.${state}` : '.bcol-dot', markup: `<span class="bcol-dot ${state}"></span>` })),
  ...PTOP_DOT_STATES.flatMap((state) => [
    { label: `span.ptop-dot.${state}`, markup: `<span class="ptop-dot ${state}"></span>` },
    { label: `i.ptop-dot.${state}`, markup: `<i class="ptop-dot ${state}"></i>` },
  ]),
];

const CHAT_INDICATOR = '<div class="working" id="chat"><span class="working-dots"><i></i><i></i><i></i></span><span class="working-label">x</span></div>';

// The dots are sized by the shared stylesheets, so a rule meant for another element (the chat's .working row) can only be caught in a browser.
test('every status dot is a circle in every state', async ({ page }) => {
  const cells = dots.map(({ label, markup }) => `<div class="cell" data-label="${label}" style="display:flex;align-items:flex-start">${markup}</div>`).join('');
  await page.setContent(`<style>${CSS}</style>${cells}${CHAT_INDICATOR}`);

  const { offenders, chat } = await page.evaluate(() => {
    const out: string[] = [];
    for (const cell of document.querySelectorAll<HTMLElement>('.cell')) {
      const label = cell.dataset['label']!;
      const dot = cell.firstElementChild as HTMLElement;
      const { width, height } = dot.getBoundingClientRect();
      const radius = getComputedStyle(dot).borderRadius;
      if (!(width > 0) || Math.abs(width - height) > 0.01) out.push(`${label} is ${width}x${height}`);
      else if (radius !== '50%') out.push(`${label} has border-radius ${radius}`);
    }
    const style = getComputedStyle(document.getElementById('chat') as HTMLElement);
    return { offenders: out, chat: { display: style.display, paddingTop: style.paddingTop, alignItems: style.alignItems } };
  });
  expect.soft(offenders).toEqual([]);
  expect.soft(chat, 'the chat working indicator stays a padded flex row').toEqual({ display: 'flex', paddingTop: '6px', alignItems: 'center' });
});
