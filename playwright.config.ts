import os from 'node:os'
import path from 'node:path'
import { defineConfig, devices } from '@playwright/test'
import { e2eServers, testSchemaPrefix } from './scripts/test-isolation.js'

// In CI, write output outside the project so artifacts don't pollute the tree.
const out = process.env.CI ? path.join(os.tmpdir(), 'under-wraps-e2e') : '.'

// Ports and schema are this checkout's own (scripts/test-isolation.ts), or set in the environment, so
// several checkouts can run these tests at once. Set here, before any test file loads server/env.ts,
// they reach the test processes as well as the servers, overriding .env.test.
const { webPort, apiPort, web: WEB, api: API } = e2eServers()
process.env.DB_SCHEMA = testSchemaPrefix()
process.env.APP_URL = WEB

export default defineConfig({
  testDir: 'tests/e2e',
  // Every test seeds its own people and event, so tests run side by side against one server.
  fullyParallel: true,
  workers: Number(process.env.E2E_WORKERS ?? 3),
  outputDir: path.join(out, 'test-results'),
  reporter: [['html', { open: 'never', outputFolder: path.join(out, 'playwright-report') }]],
  // A failure keeps a trace (actions, DOM snapshots, network), uploaded with the rest of CI's output,
  // so a test that fails only now and then can be read afterwards.
  use: { baseURL: WEB, trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    // Many of our people use iPhones and iPads. Playwright's WebKit isn't iOS Safari, but it's closer than
    // Chromium in how a page is left, reloaded or hidden, so the tests of that (tagged @leave-page) run
    // here too. Only those, so the run doesn't take twice as long.
    { name: 'webkit', use: { ...devices['iPhone 15'] }, grep: /@leave-page/ },
  ],
  // Ports of their own, so a dev server for another project on 3000 or 3001
  // is never mistaken for this app. Never reuse a running server. With
  // --no-override, .env.test fills in only what the settings above leave unset.
  webServer: [
    {
      command: 'npx env-cmd --no-override -f .env.test vite',
      url: WEB,
      env: { WEB_PORT: String(webPort), API_PROXY_TARGET: API },
      reuseExistingServer: false,
    },
    {
      command: 'npx env-cmd --no-override -f .env.test tsx server/dev.ts',
      url: `${API}/api/health`,
      env: { API_PORT: String(apiPort), DB_SCHEMA: process.env.DB_SCHEMA, APP_URL: WEB },
      reuseExistingServer: false,
    },
  ],
})
