import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startCore, type Core } from './core';
import { isAlive, terminalLaunches } from './helpers';

let core: Core | undefined;

// Wide enough that the terminal fits a whole typed answer on one row.
test.use({ viewport: { width: 1600, height: 1000 } });

test.afterEach(async () => {
  const launched = core ? terminalLaunches(core.record) : [];
  await core?.stop();
  core = undefined;
  for (const { pid } of launched) expect(isAlive(pid), `the session terminal ${pid} outlived the core`).toBe(false);
});

const GATE = 'packages/core/src/gate';
const part = (path: string, kind: 'read' | 'change' | 'new', role: string) => ({ path, kind, role });
// The A2 plan: five files of the gate and the policy, the last one named where the code has no such file.
const A2_PARTS = [
  part('packages/core/src/hook/pre-tool-use.mjs', 'read', 'Calls the route'),
  part(`${GATE}/hook-route.ts`, 'read', 'Receives the call'),
  part(`${GATE}/hook-gate.ts`, 'change', 'Asks the budget'),
  part(`${GATE}/scope.ts`, 'read', 'Holds the scope'),
  part(`${GATE}/small-edit-budget.ts`, 'new', 'The small edit budget'),
  part(`${GATE}/policy.ts`, 'change', 'Kind change'),
];
const A2_LINKS = [
  { from: A2_PARTS[0]!.path, to: A2_PARTS[1]!.path },
  { from: A2_PARTS[1]!.path, to: A2_PARTS[2]!.path },
  { from: A2_PARTS[2]!.path, to: A2_PARTS[3]!.path },
  { from: A2_PARTS[2]!.path, to: A2_PARTS[4]!.path },
];
const POLICY_PLAN = { title: 'Fix policy', summary: 'Move the kind check of the policy into the gate.', parts: A2_PARTS, links: A2_LINKS };
const SCOPE_PLAN = { title: 'Widen scope', summary: 'Let the gate scope take a glob.', parts: [part(`${GATE}/scope.ts`, 'change', 'Takes a glob')] };

const screen = (page: Page): Locator => page.locator('.bsess-term .xterm-rows');
const chip = (page: Page): Locator => page.locator('.bsess-chip');
const pane = (page: Page): Locator => page.getByRole('complementary', { name: 'Scheme' });

async function open(page: Page, fixture = 'board-plan'): Promise<Core> {
  core = await startCore('multi-turn', {}, fixture, null, null, { commit: true });
  await page.goto(core.url);
  await expect(page.getByRole('group', { name: 'To do', exact: true })).toBeVisible();
  return core;
}

let launchedAt = 0;

// The core refuses an answer typed from a button until a launch's first startup check, 2 s in.
const afterStartupCheck = (): Promise<void> => expect.poll(() => Date.now() - launchedAt, { message: 'the startup check of the session' }).toBeGreaterThan(2_000);

async function startSession(page: Page, engine: 'Claude' | 'Terminal' = 'Claude'): Promise<void> {
  await page.getByRole('group', { name: 'To do', exact: true }).getByRole('button', { name: 'New session' }).click();
  const dialog = page.getByRole('dialog', { name: 'New session' });
  await dialog.getByRole('radio', { name: engine, exact: true }).click();
  await expect(dialog.getByRole('radio', { name: engine, exact: true })).toBeChecked();
  await dialog.getByRole('button', { name: 'Start' }).click();
  launchedAt = Date.now();
  await expect(screen(page)).toContainText(engine === 'Claude' ? 'FAKE CLAUDE INTERACTIVE' : /\S/, { timeout: 30_000 });
}

// Types a line into the open terminal as a person would.
async function typeLine(page: Page, text: string): Promise<void> {
  await page.locator('.bsess-term .xterm').click();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

// The fake prints a turn's answer after the Stop hook: the screen shows it only once CodeRay has seen the turn end.
const answered = (page: Page, text: string): Promise<void> => expect(screen(page)).toContainText(`● ${text}`, { timeout: 15_000 });

async function propose(page: Page, plan: unknown): Promise<void> {
  await typeLine(page, `/plan ${JSON.stringify(plan)}`);
  await expect(screen(page)).toContainText('✓ mcp__coderay__propose_plan done', { timeout: 15_000 });
}

async function showPane(page: Page): Promise<void> {
  const toggle = page.getByRole('button', { name: 'Scheme', exact: true });
  if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
  await expect(pane(page)).toBeVisible();
}

const backToBoard = (page: Page): Promise<void> => page.getByRole('button', { name: 'Board', exact: true }).click();
const boardChip = (card: Locator): Locator => card.locator('.bchip');

test('a plan proposed by the agent shows on the card within two seconds and approve reaches the agent', async ({ page }) => {
  await open(page);
  await startSession(page);
  await propose(page, POLICY_PLAN);

  await expect(chip(page)).toHaveText('Needs you · plan ready');
  await backToBoard(page);
  const opened = page.locator('.bcard');
  await expect(boardChip(opened)).toHaveText('Plan ready · stops by instruction', { timeout: 2000 });
  await opened.click();
  await showPane(page);
  await expect(pane(page).getByRole('tab', { name: 'Plan', selected: true })).toBeVisible();
  await expect(pane(page).locator('.spart')).toHaveCount(6);
  await expect(pane(page).getByRole('button', { name: `${GATE}/policy.ts, not in code → packages/core/src/policy/policy.ts` })).toBeVisible();

  await pane(page).getByRole('button', { name: new RegExp(`^${GATE}/small-edit-budget\\.ts, new`) }).click();
  await pane(page).getByRole('textbox', { name: `Note on ${GATE}/small-edit-budget.ts` }).fill('name it after the rule');
  await page.keyboard.press('Enter');
  await afterStartupCheck();
  await pane(page).getByRole('button', { name: 'Approve plan' }).click();

  await expect(screen(page)).toContainText('> Plan approved, with notes:');
  await expect(screen(page)).toContainText(`1. ${GATE}/small-edit-budget.ts: name it after the rule`);
  await answered(page, 'fake answer to: Plan approved, with notes:');
  await expect(chip(page)).toHaveText('Plan approved');
});

test('a review from the agent counts the real diff', async ({ page }) => {
  const project = await open(page);
  await startSession(page);
  await propose(page, SCOPE_PLAN);
  await showPane(page);
  await afterStartupCheck();
  await pane(page).getByRole('button', { name: 'Approve plan' }).click();
  await answered(page, 'fake answer to: Plan approved. Go ahead.');

  await backToBoard(page);
  // The card's chip changes with its state, so the card is found by its id from here on.
  const claude = page.locator(`.bcard[data-card-id="${await page.locator('.bcard').getAttribute('data-card-id')}"]`);
  await startSession(page, 'Terminal');
  await typeLine(page, `echo x >> ${GATE}/scope.ts`);
  await typeLine(page, 'echo y > packages/core/src/new.ts');
  await expect.poll(() => project.file(`${GATE}/scope.ts`).endsWith('x\n')).toBe(true);
  await expect.poll(() => { try { return project.file('packages/core/src/new.ts'); } catch { return null; } }).toBe('y\n');

  await backToBoard(page);
  await claude.click();
  await typeLine(page, `/review ${JSON.stringify({ summary: 'Scope takes a glob.', files: [`${GATE}/scope.ts`] })}`);
  await expect(screen(page)).toContainText('✓ mcp__coderay__show_review done', { timeout: 15_000 });
  await expect(chip(page)).toHaveText('Needs you · review');
  await backToBoard(page);
  await expect(boardChip(claude)).toHaveText('Review ready', { timeout: 2000 });
  await claude.click();
  await showPane(page);
  await expect(pane(page).getByRole('tab', { name: 'Review', selected: true })).toBeVisible();
  await expect(pane(page).getByRole('button', { name: /scope\.ts, \+1 · as planned$/ })).toBeVisible();
  await expect(pane(page).getByRole('button', { name: /new\.ts, new · \+1 · not in your review$/ })).toBeVisible();

  const row = pane(page).locator('.rscheme-row', { hasText: 'new.ts' });
  await afterStartupCheck();
  await row.getByRole('button', { name: 'Ask why' }).click();
  await expect(screen(page)).toContainText('> packages/core/src/new.ts changed but was not in your review. Did you change it?');
  await expect(row.getByRole('button', { name: 'Asked' })).toBeVisible();

  await pane(page).getByRole('button', { name: /scope\.ts, \+1 · as planned$/ }).click();
  await pane(page).getByRole('button', { name: 'Open diff' }).click();
  await expect(pane(page).getByRole('region', { name: `Diff of ${GATE}/scope.ts` })).toContainText('+x');
  await page.keyboard.press('Escape');
  await expect(pane(page).getByRole('region', { name: /^Diff of/ })).toHaveCount(0);

  await afterStartupCheck();
  await pane(page).getByRole('button', { name: 'Accept changes' }).click();
  await expect(screen(page)).toContainText('> Changes accepted.');
});

test('a hand-typed answer closes the plan', async ({ page }) => {
  await open(page);
  await startSession(page);
  await propose(page, SCOPE_PLAN);
  await showPane(page);
  await expect(chip(page)).toHaveText('Needs you · plan ready');

  await typeLine(page, 'go ahead');
  await expect(pane(page).getByText('Answered in the terminal')).toBeVisible();
  await answered(page, 'fake answer to: go ahead');
  await expect(chip(page)).toHaveText('Plan approved');
});

test('a permission prompt makes the card need you', async ({ page }) => {
  await open(page);
  await startSession(page);
  await typeLine(page, '/ask');
  await expect(screen(page)).toContainText('Allow Bash? (y/n)');
  await expect(chip(page)).toHaveText('Needs you');
  await backToBoard(page);
  const opened = page.locator('.bcard');
  await expect(boardChip(opened)).toHaveText('Needs you', { timeout: 2000 });

  await opened.click();
  await page.locator('.bsess-term .xterm').click();
  await page.keyboard.press('y');
  await answered(page, 'Bash ran ls');
  // A card the owner has open is read: it settles on Idle, and on Unread once the owner has left it (board.spec).
  await expect(chip(page)).toHaveText('Idle');
});

test('the C4 tab shows for a project with containers', async ({ page }) => {
  await open(page, 'c4-web');
  await startSession(page);
  await propose(page, { title: 'Change the header', summary: 'The header gets a title.', parts: [part('src/views/header.ts', 'change', 'Gets a title')] });
  await showPane(page);
  await expect(pane(page).getByRole('tab')).toHaveText(['Plan', 'Review', 'Overview', 'C4']);

  await pane(page).getByRole('tab', { name: 'C4' }).click();
  await expect(pane(page).locator('.c4-card.in-plan').first()).toBeVisible({ timeout: 15_000 });
});

test('the scheme pane stacks under the terminal at 900px', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await open(page);
  await startSession(page);
  await propose(page, SCOPE_PLAN);
  await showPane(page);

  await expect(pane(page)).toHaveClass(/is-stacked/);
  const [terminal, scheme] = await Promise.all([page.locator('.bsess-term').boundingBox(), pane(page).boundingBox()]);
  expect(scheme!.y).toBeGreaterThanOrEqual(terminal!.y + terminal!.height - 1);
  await expect(pane(page).getByRole('separator', { name: 'Scheme height' })).toHaveAttribute('aria-orientation', 'horizontal');
});

test('the scheme pane fills the session and the terminal comes back running, at 1600px and stacked at 900px', async ({ page }) => {
  await open(page);
  await startSession(page);
  await propose(page, SCOPE_PLAN);
  await showPane(page);
  const body = page.locator('.bsess-body');
  const terminal = page.locator('.bsess-term');
  const expand = pane(page).getByRole('button', { name: 'Expand scheme' });

  for (const width of [1600, 900]) {
    await page.setViewportSize({ width, height: 1000 });
    await expand.click();
    await expect(body).toHaveClass(/is-scheme-max/);
    await expect(terminal).toBeHidden();
    const [bodyBox, paneBox] = await Promise.all([body.boundingBox(), pane(page).boundingBox()]);
    expect(Math.abs(paneBox!.width - bodyBox!.width)).toBeLessThan(2);
    expect(Math.abs(paneBox!.height - bodyBox!.height)).toBeLessThan(2);
    await expect(pane(page).getByRole('separator')).toHaveCount(0);

    // Esc restores the terminal and gives it the keyboard.
    await pane(page).getByRole('tab', { name: 'Plan', selected: true }).focus();
    await page.keyboard.press('Escape');
    await expect(body).not.toHaveClass(/is-scheme-max/);
    await expect(terminal).toBeVisible();
    await expect(page.locator('.bsess-term .xterm-helper-textarea')).toBeFocused();
  }

  // Hidden, not unmounted: what the session printed meanwhile is still on the screen, and it still answers.
  await expand.click();
  await expect(terminal).toBeHidden();
  await pane(page).getByRole('button', { name: 'Restore scheme' }).click();
  await expect(screen(page)).toContainText('✓ mcp__coderay__propose_plan done');
  await typeLine(page, 'still here');
  await answered(page, 'fake answer to: still here');
});

test('a window that gets shorter while the scheme fills the screen leaves the restored terminal at its last prompt', async ({ page }) => {
  await open(page);
  await startSession(page);
  // Enough turns that the screen has a scrollback above it.
  for (let turn = 1; turn <= 16; turn += 1) {
    await typeLine(page, `turn ${turn}`);
    await answered(page, `fake answer to: turn ${turn}`);
  }
  await showPane(page);
  await pane(page).getByRole('button', { name: 'Expand scheme' }).click();
  await expect(page.locator('.bsess-body')).toHaveClass(/is-scheme-max/);

  await page.setViewportSize({ width: 1600, height: 650 });
  await pane(page).getByRole('button', { name: 'Restore scheme' }).click();
  await expect(page.locator('.bsess-term')).toBeVisible();
  await expect(screen(page)).toContainText('● fake answer to: turn 16');
});

test('a double-click on the scheme header fills the screen, and Esc brings the terminal back without leaving the session', async ({ page }) => {
  await open(page);
  await startSession(page);
  await propose(page, SCOPE_PLAN);
  await showPane(page);
  const body = page.locator('.bsess-body');

  // The header's own background, where the mouse leaves the keyboard on the page and not on a button.
  const head = (await pane(page).locator('.scheme-head').boundingBox())!;
  await page.mouse.dblclick(head.x + head.width / 2, head.y + 4);
  await expect(body).toHaveClass(/is-scheme-max/);
  await expect(page.locator('.bsess-term')).toBeHidden();

  await page.keyboard.press('Escape');
  await expect(page.locator('.bsess-term')).toBeVisible();
  await expect(body).not.toHaveClass(/is-scheme-max/);
  await expect(page.locator('.bsess-term .xterm-helper-textarea')).toBeFocused();
});

test('the scheme toggle opens an on-demand review', async ({ page }) => {
  const project = await open(page);
  await startSession(page);
  appendFileSync(join(project.root, GATE, 'scope.ts'), 'export const touched = true;\n');

  await showPane(page);
  await expect(pane(page).getByRole('tab', { name: 'Review', selected: true })).toBeVisible();
  await expect(pane(page).getByRole('heading', { name: 'Review · on demand' })).toBeVisible();
  await expect(pane(page).getByRole('button', { name: /scope\.ts, \+1/ })).toBeVisible();
});
