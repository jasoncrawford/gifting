import os from 'node:os'
import path from 'node:path'
import { defineConfig } from '@playwright/test'

// In CI, write output outside the project so artifacts don't pollute the tree.
const out = process.env.CI ? path.join(os.tmpdir(), 'under-wraps-e2e') : '.'

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: false,
  workers: 1,
  outputDir: path.join(out, 'test-results'),
  reporter: [['html', { open: 'never', outputFolder: path.join(out, 'playwright-report') }]],
  use: { baseURL: 'http://localhost:3000' },
  webServer: [
    {
      command: 'npx env-cmd -f .env.test vite',
      url: 'http://localhost:3000',
      reuseExistingServer: !process.env.CI,
    },
    {
      command: 'npx env-cmd -f .env.test tsx server/dev.ts',
      url: 'http://localhost:3001/api/health',
      reuseExistingServer: !process.env.CI,
    },
  ],
})
