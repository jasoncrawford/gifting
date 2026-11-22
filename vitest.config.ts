import { defineConfig } from 'vitest/config'
import { SERVER_TEST_WORKERS } from './tests/server/workers.js'

export default defineConfig({
  test: {
    // Files run side by side. Each integration worker has its own schema and mail folder.
    maxWorkers: SERVER_TEST_WORKERS,
    projects: [
      {
        // Pure logic: no database, no services, no settings. Seconds to run.
        test: { name: 'unit', include: ['tests/unit/**/*.test.ts'] },
      },
      {
        // Real requests through the API, against the local Postgres and Supabase Auth.
        test: {
          name: 'integration',
          include: ['tests/server/**/*.test.ts'],
          globalSetup: ['tests/server/global-setup.ts'],
          setupFiles: ['tests/server/worker-env.ts'],
          hookTimeout: 30_000,
          testTimeout: 30_000,
        },
      },
    ],
  },
})
