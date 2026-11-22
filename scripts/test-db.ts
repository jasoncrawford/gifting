import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import postgres from 'postgres'

// Builds each named schema from supabase/migrations, in name order, each file with search_path set
// to that schema (so migrations must not qualify app tables with `public.`). Migrations touching
// global objects (realtime publication, storage buckets, ...) run once per schema, so they must be
// idempotent. Any other test_N schema, left by a run with more workers, is dropped.
export async function buildTestSchemas(url: string, schemas: string[]): Promise<void> {
  const dir = path.resolve(import.meta.dirname, '../supabase/migrations')
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()
  const sql = postgres(url, { max: 1, onnotice: () => {} })
  try {
    const stale = await sql`select nspname from pg_namespace where nspname ~ '^test_[0-9]+$' and nspname <> all(${schemas})`
    // The pattern above allows only safe names, so quoting is enough.
    for (const { nspname } of stale) await sql.unsafe(`drop schema "${nspname}" cascade`)
    for (const schema of schemas) {
      if (!/^test(_[0-9]+)?$/.test(schema)) throw new Error(`Refusing to rebuild schema "${schema}"`)
      await sql.unsafe(`drop schema if exists "${schema}" cascade`)
      await sql.unsafe(`create schema "${schema}"`)
      for (const file of files) {
        const text = await readFile(path.join(dir, file), 'utf8')
        await sql.begin(async (tx) => {
          await tx.unsafe(`set local search_path = "${schema}"`)
          await tx.unsafe(text)
        })
      }
    }
  } finally {
    await sql.end()
  }
}
