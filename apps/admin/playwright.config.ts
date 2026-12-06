import { defineConfig, devices } from '@playwright/test';

const overHttps = {
  baseURL: process.env.E2E_SECURE_BASE_URL ?? process.env.E2E_BASE_URL,
  ignoreHTTPSErrors: true,
};

/** Run through `pnpm e2e` (e2e/run.ts), which starts the API, worker and this app first. */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: process.env.CI ? 2 : 3,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: process.env.E2E_BASE_URL,
    trace: 'off',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: '**/*.platform.spec.ts',
      use: { ...devices['Desktop Chrome'] },
    },
    // The journeys every supported browser must complete (ADR-0079). Phone-sized Chrome runs
    // everywhere; Firefox, WebKit and phone Safari run when E2E_BROWSERS names them (CI installs
    // those browsers), through `pnpm e2e` (e2e/run.ts).
    {
      name: 'mobile-chrome',
      testMatch: '**/cross-browser.spec.ts',
      use: { ...devices['Pixel 7'] },
    },
    {
      name: 'firefox',
      testMatch: '**/cross-browser.spec.ts',
      use: { ...devices['Desktop Firefox'] },
    },
    // WebKit keeps the Secure session cookie only over HTTPS, so it reaches the admin app
    // through the runner's HTTPS front with a throwaway certificate (e2e/https-front.ts).
    {
      name: 'webkit',
      testMatch: '**/cross-browser.spec.ts',
      use: { ...devices['Desktop Safari'], ...overHttps },
    },
    {
      name: 'mobile-safari',
      testMatch: '**/cross-browser.spec.ts',
      use: { ...devices['iPhone 14'], ...overHttps },
    },
    // Tests that change platform-wide state (EventHub's published terms, ADR-0075). `pnpm e2e`
    // (e2e/run.ts) runs them after all others, one at a time, so they cannot affect them.
    {
      name: 'platform-wide',
      testMatch: '**/*.platform.spec.ts',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
