import { expect, test, type Locator, type Page } from '@playwright/test';
import { startCore, type Core } from './core';
import { isAlive, terminalLaunches } from './helpers';

let core: Core | undefined;

test.afterEach(async () => {
  const launched = core ? terminalLaunches(core.record) : [];
  await core?.stop();
  core = undefined;
  for (const { pid } of launched) expect(isAlive(pid), `the session terminal ${pid} outlived the core`).toBe(false);
});

const column = (page: Page, name: string): Locator => page.getByRole('group', { name, exact: true });
const card = (page: Page, title: string): Locator => page.locator('.bcard', { hasText: title });
const screen = (page: Page): Locator => page.locator('.bsess-term .xterm-rows');

async function open(page: Page, scenario = 'multi-turn', env: Record<string, string> = {}, fixture = 'tiny'): Promise<Core> {
  core = await startCore(scenario, env, fixture);
  await page.goto(core.url);
  await expect(column(page, 'To do')).toBeVisible();
  return core;
}

async function startSession(page: Page): Promise<void> {
  await column(page, 'To do').getByRole('button', { name: 'New session' }).click();
  const dialog = page.getByRole('dialog', { name: 'New session' });
  await dialog.getByRole('radio', { name: 'Claude', exact: true }).click();
  await expect(dialog.getByRole('radio', { name: 'Claude', exact: true })).toBeChecked();
  await dialog.getByRole('button', { name: 'Start' }).click();
  await expect(screen(page)).toContainText('FAKE CLAUDE INTERACTIVE', { timeout: 30_000 });
}

test('a new claude session runs in the terminal and moves through its statuses', async ({ page }) => {
  await open(page, 'multi-turn', { FAKE_CLAUDE_TUI_SLOW_MS: '4000' });
  await startSession(page);
  await expect(page.locator('.bsess-chip')).toHaveText('Idle');

  await page.locator('.bsess-term .xterm').click();
  await page.keyboard.type('hello from the board');
  await page.keyboard.press('Enter');
  await expect(screen(page)).toContainText('thinking slowly');
  await expect(page.locator('.bsess-chip')).toHaveText('Working');
  const row = page.getByRole('complementary', { name: 'Sessions' }).locator('.spanel-row', { hasText: 'hello from the board' });
  await expect(row).toHaveAttribute('aria-current', 'true');
  await expect(row.locator('.spanel-state')).toHaveText('Working');

  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await expect(row).not.toHaveAttribute('aria-current', 'true');
  const opened = card(page, 'hello from the board');
  await expect(opened).toBeVisible();
  await expect(opened.locator('.bchip')).toHaveText('Working');
  await expect(opened.locator('.bchip')).toHaveText('Unread', { timeout: 15_000 });

  await row.click();
  await expect(row).toHaveAttribute('aria-current', 'true');
  await expect(screen(page)).toContainText('fake answer to: hello from the board');
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await expect(opened.locator('.bchip')).toHaveText('Idle');
});

test('the board is editable and survives a reload', async ({ page }) => {
  await open(page);
  await startSession(page);
  await page.getByRole('button', { name: 'Board', exact: true }).click();

  await column(page, 'To do').getByRole('heading', { name: 'To do' }).dblclick();
  await page.getByRole('textbox', { name: 'Column name' }).fill('Backlog');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Add column' }).click();
  await page.getByRole('textbox', { name: 'New column name' }).fill('Parked');
  await page.keyboard.press('Enter');
  const names = ['Backlog', 'In progress', 'Review', 'Done', 'Parked'];
  await expect(page.locator('.bcol-name')).toHaveText(names);

  const session = card(page, 'claude');
  await expect(column(page, 'Backlog').locator('[data-card-id]')).toHaveCount(1);
  await session.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await expect(column(page, 'In progress').locator('[data-card-id]')).toHaveCount(1);
  await expect(column(page, 'Backlog').locator('[data-card-id]')).toHaveCount(0);

  await page.reload();
  await expect(page.locator('.bcol-name')).toHaveText(names);
  await expect(column(page, 'In progress').locator('[data-card-id]')).toHaveCount(1);
  await expect(column(page, 'Backlog').locator('[data-card-id]')).toHaveCount(0);
});

test('Overview tab appears only with an overview', async ({ page }) => {
  await open(page);
  const views = page.getByRole('tablist', { name: 'Project view' });
  await expect(views.getByRole('tab')).toHaveText(['Board', 'Overview']);
  await expect(views.getByRole('tab', { name: 'C4' })).toHaveCount(0);

  // With the background AI off and nothing built the tab says so instead of opening an empty card.
  const overview = views.getByRole('tab', { name: 'Overview' });
  await expect(overview).toHaveAttribute('aria-disabled', 'true');
  await expect(overview).toHaveAttribute('title', 'Turn on background AI in Settings to see the overview');
  await overview.click({ force: true });
  await expect(overview).toHaveAttribute('aria-selected', 'false');
  await expect(column(page, 'To do')).toBeVisible();
});
