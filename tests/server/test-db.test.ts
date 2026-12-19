import { afterAll, describe, expect, it } from 'vitest'
import { sql } from '../../server/db.js'
import { buildTestSchemas, dropStaleTestSchemas } from '../../scripts/test-db.js'

// Schemas no real run uses, so this file can't disturb another worker or checkout.
const PREFIX = 'testdbcheck'
const OTHER = 'testdbcheckother'
const created = [`${PREFIX}_1`, `${PREFIX}_2`, `${PREFIX}_9`, PREFIX, `${OTHER}_1`]

async function schemas(): Promise<string[]> {
  const rows = await sql`select nspname from pg_namespace where nspname = any(${created})`
  return rows.map((r) => r.nspname as string).sort()
}

afterAll(async () => {
  for (const name of created) await sql.unsafe(`drop schema if exists "${name}" cascade`)
})

describe('the test schema setup', () => {
  it("drops only its own prefix's numbered schemas that are no longer used", async () => {
    for (const name of created) await sql.unsafe(`create schema if not exists "${name}"`)

    await dropStaleTestSchemas(process.env.DATABASE_URL!, PREFIX, [`${PREFIX}_1`, `${PREFIX}_2`])

    // testdbcheck_9 is stale; the browser tests' schema and another prefix's schema are left alone.
    expect(await schemas()).toEqual([PREFIX, `${PREFIX}_1`, `${PREFIX}_2`, `${OTHER}_1`].sort())
  })

  it('refuses to rebuild a schema that is not a test schema', async () => {
    await expect(buildTestSchemas(process.env.DATABASE_URL!, ['public'])).rejects.toThrow(/Refusing/)
  })
})
