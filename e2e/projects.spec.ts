import { expect, test, type Page } from '@playwright/test';
import { startHub, type Hub } from './core';

let hub: Hub | undefined;

test.afterEach(async () => {
  try {
    await hub?.stop();
  } finally {
    hub = undefined;
  }
});

const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Projects' });
const tab = (page: Page, name: string) => sidebar(page).getByRole('button', { name, exact: true });
const tabs = (page: Page) => sidebar(page).locator('.sh-side-project');

async function expectShown(page: Page, name: string): Promise<void> {
  await expect(tab(page, name)).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveTitle(`${name} · CodeRay`);
}

test('shows a tab per project of the hub and switches by click and by keyboard', async ({ page }) => {
  hub = await startHub(['alpha', 'beta']);
  await page.goto(hub.url);
  await expect(tabs(page)).toHaveCount(2);
  await expect(tabs(page).nth(0)).toContainText('alpha');
  await expect(tabs(page).nth(1)).toContainText('beta');

  await tab(page, 'alpha').click();
  await expectShown(page, 'alpha');
  await expect(tab(page, 'beta')).not.toHaveAttribute('aria-current', 'page');
  await tab(page, 'beta').click();
  await expectShown(page, 'beta');
  await expect(tab(page, 'alpha')).not.toHaveAttribute('aria-current', 'page');

  await page.keyboard.press('ControlOrMeta+1');
  await expectShown(page, 'alpha');
  await page.keyboard.press('ControlOrMeta+2');
  await expectShown(page, 'beta');
});

test('opens a third project from the plus menu and shows it', async ({ page }) => {
  hub = await startHub(['alpha', 'beta']);
  const gamma = hub.addProject('gamma');
  await page.goto(hub.url);
  await expect(tabs(page)).toHaveCount(2);

  await page.getByRole('button', { name: 'Open project', exact: true }).click();
  await page.getByRole('menu', { name: 'Open project' }).getByRole('menuitem', { name: /Open folder/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Open project' });
  const input = dialog.getByLabel('Folder path');
  // The first listing fills the field when it arrives and would overwrite what is typed before that.
  await expect(input).not.toHaveValue('');
  await input.fill(gamma);
  await input.press('Enter');
  await dialog.getByRole('button', { name: 'Open this folder' }).click();

  await expect(dialog).toBeHidden({ timeout: 60_000 });
  await expect(tabs(page)).toHaveCount(3);
  await expect(tabs(page).nth(2)).toContainText('gamma');
  await expectShown(page, 'gamma');
  await expect.poll(() => hub?.coresOf(gamma).length, { timeout: 30_000 }).toBeGreaterThan(0);
});

test('closes an idle project with its tab button and ends its core', async ({ page }) => {
  hub = await startHub(['alpha', 'beta']);
  const beta = hub.root('beta');
  await page.goto(hub.url);
  await expect(tabs(page)).toHaveCount(2);
  await expect.poll(() => hub?.coresOf(beta).length, { timeout: 60_000 }).toBeGreaterThan(0);
  // A starting core counts as working, and closing a working project asks first.
  await expect(tab(page, 'beta')).toHaveClass(/\bs-idle\b/, { timeout: 60_000 });

  await tab(page, 'beta').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Close project/ }).click();

  await expect(page.getByRole('dialog', { name: 'Close beta' })).toHaveCount(0);
  await expect(tabs(page)).toHaveCount(1);
  await expect(tab(page, 'beta')).toHaveCount(0);
  await expectShown(page, 'alpha');
  await expect.poll(() => hub?.coresOf(beta).length, { timeout: 30_000 }).toBe(0);
  await expect(tab(page, 'beta')).toHaveCount(0);
});

test('lists the open projects in the palette and switches to the chosen one with Enter', async ({ page }) => {
  hub = await startHub(['alpha', 'beta']);
  await page.goto(hub.url);
  await expect(tabs(page)).toHaveCount(2);
  await tab(page, 'beta').click();
  await expectShown(page, 'beta');

  await page.keyboard.press('ControlOrMeta+P');
  const palette = page.getByRole('dialog', { name: 'Switch project' });
  await expect(palette.getByRole('option', { name: /alpha/ })).toBeVisible();
  await expect(palette.getByRole('option', { name: /beta/ })).toBeVisible();

  await palette.getByLabel('Project').fill('alpha');
  await expect(palette.getByRole('option', { name: /alpha/ })).toHaveAttribute('aria-selected', 'true');
  await palette.getByLabel('Project').press('Enter');

  await expect(palette).toBeHidden();
  await expectShown(page, 'alpha');
});

// `drag` names the element whose window drag region holds the control's centre, or is null.
interface Probe { label: string; top: boolean; drag: string | null }

// Electron hit-tests window drag regions natively, ahead of the DOM, and takes them from layout, so the drag rect of an unseen element
// still takes the click. Regions apply in document order: a later no-drag cuts into an earlier drag.
async function probe(page: Page, selector: string): Promise<Probe[]> {
  return page.evaluate((controls) => {
    const regions = [...document.querySelectorAll('*')].flatMap((element) => {
      const mode = getComputedStyle(element).getPropertyValue('-webkit-app-region');
      const name = `${element.closest('.pboard.away') ? 'hidden ' : ''}${element.tagName.toLowerCase()}.${[...element.classList].join('.')}`;
      return mode === 'drag' || mode === 'no-drag' ? [...element.getClientRects()].map((rect) => ({ owner: mode === 'drag' ? name : null, rect })) : [];
    });
    return [...document.querySelectorAll(controls)].filter((element) => element.getClientRects().length > 0).map((element) => {
      const box = element.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      const drag = regions.reduce<string | null>((inside, { owner, rect }) => (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom ? owner : inside), null);
      return { label: element.getAttribute('aria-label') ?? element.textContent?.trim() ?? '', top: element.contains(document.elementFromPoint(x, y)), drag };
    });
  }, selector);
}

test('a hidden project leaves no window drag region over the shown session header', async ({ page }) => {
  hub = await startHub(['alpha', 'beta']);
  await page.goto(hub.url);
  await expect(tabs(page)).toHaveCount(2);
  await tab(page, 'beta').click();
  await expectShown(page, 'beta');
  const shown = page.locator('.pboard:not(.away)');
  await shown.getByRole('group', { name: 'To do', exact: true }).getByRole('button', { name: 'New session' }).click();
  const dialog = page.getByRole('dialog', { name: 'New session' });
  await dialog.getByRole('radio', { name: 'Terminal', exact: true }).click();
  await dialog.getByRole('button', { name: 'Start' }).click();
  await expect(shown.locator('.bsess-term .xterm-rows')).toContainText(/\S/, { timeout: 30_000 });

  const controls = await probe(page, '.pboard:not(.away) .bsess-head button');
  expect(controls.map((control) => control.label)).toContain('Board');
  expect(controls.filter((control) => !control.top || control.drag)).toEqual([]);

  await tab(page, 'alpha').click();
  await expectShown(page, 'alpha');
  expect(await probe(page, '.pboard:not(.away) .pb-name')).toEqual([{ label: 'alpha', top: true, drag: 'h1.pb-name' }]);
});
