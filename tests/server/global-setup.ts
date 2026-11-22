import { buildTestSchemas } from '../../scripts/test-db.js'
import { SERVER_TEST_WORKERS } from './workers.js'

// One schema per worker, so tests that run a job over the whole database never meet another file's data.
export default async function setup(): Promise<void> {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('Missing environment variable DATABASE_URL')
  await buildTestSchemas(url, Array.from({ length: SERVER_TEST_WORKERS }, (_, i) => `test_${i + 1}`))
}
