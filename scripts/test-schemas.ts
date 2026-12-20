import postgres from 'postgres'
import { isOwnTestSchema, isTestSchema, testSchemaPrefix } from './test-isolation.js'

// Lists the test schemas in the local database, marking this checkout's own. With --drop, drops
// every test schema that isn't this checkout's: the leftovers of checkouts that are gone or have
// moved. Run --drop only when no other checkout is running tests, or it pulls schemas out from under them.
const url = process.env.DATABASE_URL
if (!url) throw new Error('Missing environment variable DATABASE_URL')
const drop = process.argv.includes('--drop')
const prefix = testSchemaPrefix()
const sql = postgres(url, { max: 1, onnotice: () => {} })
try {
  const rows = await sql<{ nspname: string }[]>`select nspname from pg_namespace where nspname like 'test%' order by nspname`
  const schemas = rows.map((r) => r.nspname).filter(isTestSchema)
  for (const name of schemas) {
    const own = isOwnTestSchema(name, prefix)
    if (drop && !own) {
      // isTestSchema allows only safe names, so quoting is enough.
      await sql.unsafe(`drop schema "${name}" cascade`)
      console.log(`dropped ${name}`)
    } else {
      console.log(own ? `${name} (this checkout)` : name)
    }
  }
  if (schemas.length === 0) console.log('no test schemas')
} finally {
  await sql.end()
}
