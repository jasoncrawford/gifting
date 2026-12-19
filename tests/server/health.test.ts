import { describe, expect, it } from 'vitest'
import { app } from '../../server/app.js'
import { sql } from '../../server/db.js'
import { testSchemaPrefix } from '../../scripts/test-isolation.js'

describe('health', () => {
  it('GET /api/health returns ok', async () => {
    const res = await app.request('/api/health')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it("runs against its worker's own test schema", async () => {
    const [row] = await sql`select current_schema() as schema`
    expect(row.schema).toMatch(new RegExp(`^${testSchemaPrefix()}_[0-9]+$`))
  })
})
