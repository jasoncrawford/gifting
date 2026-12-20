import { buildTestSchemas, dropStaleTestSchemas } from '../../scripts/test-db.js'
import { serverTestSchemas, testSchemaPrefix } from '../../scripts/test-isolation.js'
import { SERVER_TEST_WORKERS } from './workers.js'

// One schema per worker, so tests that run a job over the whole database never meet another file's
// data. Named from the checkout's schema prefix, so runs from other checkouts use schemas of their own.
export default async function setup(): Promise<void> {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('Missing environment variable DATABASE_URL')
  const prefix = testSchemaPrefix()
  const schemas = serverTestSchemas(prefix, SERVER_TEST_WORKERS)
  await dropStaleTestSchemas(url, prefix, schemas)
  await buildTestSchemas(url, schemas)
}
