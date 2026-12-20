import { testSchemaPrefix } from '../../scripts/test-isolation.js'

// Runs before each server test file is imported: points it at its worker's own schema and mail
// folder, before server/env.ts reads them.
const worker = process.env.VITEST_POOL_ID ?? '1'
process.env.DB_SCHEMA = `${testSchemaPrefix()}_${worker}`
process.env.MAIL_FILE_DIR = `${process.env.MAIL_FILE_DIR ?? '.tmp/mail'}/worker-${worker}`
