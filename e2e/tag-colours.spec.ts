import { expect, test, type Locator, type Page } from '@playwright/test';
import { startCore, startHub, type Core, type Hub } from './core';
import { isAlive, terminalLaunches } from './helpers';

let hub: Hub | undefined;
let core: Core | undefined;

test.afterEach(async () => {
  const launched = core ? terminalLaunches(core.record) : [];
  try {
    await hub?.stop();
    await core?.stop();
  } finally {
    hub = undefined;
    core = undefined;
  }
  for (const { pid } of launched) expect(isAlive(pid), `the session terminal ${pid} outlived the core`).toBe(false);
});

const swatch = (group: Locator, name: string): Locator => group.getByRole('menuitemradio', { name, exact: true });

test('the project menu colour row is one stop for the arrow keys; Space and Enter pick, the row keeps the focus and the colour comes back after a reload', async ({ page }) => {
  hub = await startHub(['alpha', 'beta']);
  await page.goto(hub.url);
  const bar = page.getByRole('banner', { name: 'Projects' });
  const alpha = bar.getByRole('tab', { name: 'alpha', exact: true });
  const beta = bar.getByRole('tab', { name: 'beta', exact: true });
  const menu = page.getByRole('menu');
  const colours = menu.getByRole('group', { name: 'Project colour' });
  const close = menu.getByRole('menuitem', { name: /Close project/ });
  await expect(alpha).toBeVisible();

  await beta.focus();
  await page.keyboard.press('Shift+F10');
  await expect(close).toBeFocused();
  // The colour row is a single stop between the menu's items: up from Close project lands on its tab stop, which is "No colour" while none is set.
  await page.keyboard.press('ArrowUp');
  await expect(swatch(colours, 'No colour')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(swatch(colours, 'Orange')).toBeFocused();
  await expect(swatch(colours, 'No colour')).toBeChecked();
  await page.keyboard.press('ArrowDown');
  await expect(close).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(swatch(colours, 'Orange')).toBeFocused();

  await page.keyboard.press('Space');
  await expect(menu).toBeHidden();
  await expect(beta).toHaveAttribute('data-tag', 'orange');
  await expect(beta).toBeFocused();
  await expect(alpha).not.toHaveAttribute('data-tag', /.*/);

  await page.keyboard.press('Shift+F10');
  await page.keyboard.press('ArrowUp');
  await expect(swatch(colours, 'Orange')).toBeChecked();
  await expect(swatch(colours, 'Orange')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  await expect(beta).toHaveAttribute('data-tag', 'yellow');
  await expect(beta).toBeFocused();

  await page.reload();
  await expect(beta).toHaveAttribute('data-tag', 'yellow');
  await expect(alpha).not.toHaveAttribute('data-tag', /.*/);
});

const column = (page: Page, name: string): Locator => page.getByRole('group', { name, exact: true });

test('the card menu colour row is one stop for the arrow keys; Space picks and the card keeps the focus', async ({ page }) => {
  core = await startCore('multi-turn', {}, 'tiny');
  await page.goto(core.url);
  await column(page, 'To do').getByRole('button', { name: 'New session' }).click();
  const dialog = page.getByRole('dialog', { name: 'New session' });
  await dialog.getByRole('radio', { name: 'Claude', exact: true }).click();
  await dialog.getByRole('button', { name: 'Start' }).click();
  await expect(page.locator('.bsess-term .xterm-rows')).toContainText('FAKE CLAUDE INTERACTIVE', { timeout: 30_000 });
  await page.getByRole('button', { name: 'Board', exact: true }).click();

  const card = page.locator('.bcard').first();
  const menu = page.getByRole('menu');
  const colours = menu.getByRole('group', { name: 'Session colour' });
  await card.focus();
  await page.keyboard.press('Shift+F10');
  await expect(menu.getByRole('menuitem', { name: /^Rename/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: /^Restart/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: /^Stop/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(swatch(colours, 'No colour')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(swatch(colours, 'Red')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: /^Delete/ })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(swatch(colours, 'Red')).toBeFocused();
  await expect(swatch(colours, 'No colour')).toBeChecked();

  await page.keyboard.press('Space');
  await expect(menu).toBeHidden();
  await expect(card).toHaveAttribute('data-tag', 'red');
  await expect(card).toBeFocused();
});
