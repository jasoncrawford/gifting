import { buildTestSchemas } from './test-db.js'

// Rebuilds schema `test`, which the browser tests' servers use. The server tests build their own
// schema per worker (tests/server/global-setup.ts).
const url = process.env.DATABASE_URL
if (!url) throw new Error('Missing environment variable DATABASE_URL')
await buildTestSchemas(url, ['test'])
console.log('test schema ready')
