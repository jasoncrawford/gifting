import { buildTestSchemas } from './test-db.js'
import { testSchemaPrefix } from './test-isolation.js'

// Rebuilds the browser tests' schema, named by the test schema prefix (see test-isolation.ts). The server
// tests build their own schema per worker (tests/server/global-setup.ts).
const url = process.env.DATABASE_URL
if (!url) throw new Error('Missing environment variable DATABASE_URL')
const schema = testSchemaPrefix()
await buildTestSchemas(url, [schema])
console.log(`${schema} schema ready`)
