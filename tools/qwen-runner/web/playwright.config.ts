import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests/browser',
  workers: 1,
  timeout: 25000,
  expect: { timeout: 5000 },
  reporter: 'list',
  use: {
    channel: process.env.KEPOS_BROWSER || 'chrome',
    headless: true,
    viewport: { width: 1340, height: 860 },
    actionTimeout: 5000,
    screenshot: 'only-on-failure',
  },
})
