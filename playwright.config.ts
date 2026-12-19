import os from 'node:os'
import path from 'node:path'
import { defineConfig } from '@playwright/test'

// In CI, write output outside the project so artifacts don't pollute the tree.
const out = process.env.CI ? path.join(os.tmpdir(), 'under-wraps-e2e') : '.'

const WEB = 'http://localhost:3100'
const API = 'http://localhost:3101'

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
  // Fixed ports of their own, so a dev server for another project on 3000 or
  // 3001 is never mistaken for this app. Never reuse a running server.
  webServer: [
    {
      command: 'npx env-cmd -f .env.test vite',
      url: WEB,
      env: { WEB_PORT: '3100', API_PROXY_TARGET: API },
      reuseExistingServer: false,
    },
    {
      command: 'npx env-cmd -f .env.test tsx server/dev.ts',
      url: `${API}/api/health`,
      env: { API_PORT: '3101' },
      reuseExistingServer: false,
    },
  ],
})
