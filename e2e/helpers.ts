import { existsSync, readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';

export async function sendMessage(page: Page, text: string): Promise<void> {
  await expect(page.getByText('core connected')).toBeVisible();
  // A prompt raised before the first map snapshot has no node to open at.
  await expect(page.getByRole('tree').getByRole('treeitem').first()).toBeVisible();
  await page.getByPlaceholder(/Message the agent/).fill(text);
  await page.keyboard.press('Enter');
}

export interface AgentLaunch {
  argv: string[];
  pid: number;
}

const recorded = (record: string): { argv?: string[]; pid?: number; interactive?: boolean }[] =>
  existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];

// The interactive claudes the core has started, oldest first: the fake records one line per process, and only the agent terminal starts it without -p.
export function terminalLaunches(record: string): AgentLaunch[] {
  return recorded(record).flatMap((entry) => (entry.interactive && entry.argv && entry.pid ? [{ argv: entry.argv, pid: entry.pid }] : []));
}

// How many times the core has checked that CodeRay's hook runs: the check is the one headless claude that keeps no session.
export const hookChecks = (record: string): number => recorded(record).filter((entry) => entry.argv?.includes('--no-session-persistence')).length;

// The conversation the chat's own headless claude was started on.
export function chatConversation(record: string): string | undefined {
  const chat = recorded(record).find((entry) => !entry.interactive && entry.argv && hasFlag(entry.argv, '--session-id'));
  return chat?.argv ? flagOf(chat.argv, '--session-id') : undefined;
}

// Every chat agent the core has started, oldest first, as the model and effort it was started on.
export const chatAgents = (record: string): (string | undefined)[][] =>
  recorded(record).flatMap((entry) => (entry.argv && hasFlag(entry.argv, '--session-id') ? [[flagOf(entry.argv, '--model'), flagOf(entry.argv, '--effort')]] : []));

export const hasFlag = (argv: string[], name: string): boolean => argv.some((arg) => arg === name || arg.startsWith(`${name}=`));

// A flag's value in either form: `--name value` or `--name=value`.
export function flagOf(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  if (at !== -1) return argv[at + 1];
  return argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// Opens the model menu, filters it and takes the first match, as a person typing would.
export async function chooseModel(page: Page, query: string): Promise<void> {
  await page.locator('.model-button').click();
  await page.getByRole('combobox', { name: 'Search models' }).fill(query);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('model-menu')).toHaveCount(0);
}

// The plan of a plan without a map is answered in the Plan tab, not in the chat.
export async function openPlanTab(page: Page): Promise<void> {
  await page.getByRole('tab', { name: /^Plan( has a plan)?$/ }).click();
}

// The classic map opens on Overview, which is empty while the background AI is off; plan nodes live on Components.
export async function showComponents(page: Page): Promise<void> {
  await page.getByRole('tablist', { name: 'Map view' }).getByRole('tab', { name: 'Components' }).click();
}
