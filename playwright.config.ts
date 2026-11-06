import { defineConfig } from '@playwright/test';

// Specs of the screen before the session board, and single tests tagged @classic: the page opens with ?classic=1 (see e2e/core.ts).
const CLASSIC = [
  'agent-terminal', 'c4-plan-line', 'chat-images', 'chat-wrap', 'chats', 'git', 'layout', 'plan-steer', 'plans', 'terminal', 'watchdog',
].map((name) => `${name}.spec.ts`);

export default defineConfig({
  testDir: 'e2e',
  globalSetup: './e2e/global-setup.ts',
  timeout: 120_000,
  workers: 1,
  forbidOnly: true,
  reporter: 'list',
  use: { headless: true },
  projects: [
    { name: 'board', testIgnore: CLASSIC, grepInvert: /@classic/ },
    { name: 'classic', testMatch: CLASSIC },
    { name: 'classic-tagged', testMatch: 'settings.spec.ts', grep: /@classic/ },
  ],
});
