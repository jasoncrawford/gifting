import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import postgres from 'postgres'
import { isTestSchema } from './test-isolation.js'

// Builds each named schema from supabase/migrations, in name order, each file with search_path set
// to that schema (so migrations must not qualify app tables with `public.`). Migrations touching
// global objects (realtime publication, storage buckets, ...) run once per schema, so they must be
// idempotent.
export async function buildTestSchemas(url: string, schemas: string[]): Promise<void> {
  for (const schema of schemas) {
    if (!isTestSchema(schema)) throw new Error(`Refusing to rebuild schema "${schema}"`)
  }
  const dir = path.resolve(import.meta.dirname, '../supabase/migrations')
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()
  const sql = postgres(url, { max: 1, onnotice: () => {} })
  try {
    for (const schema of schemas) {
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

// Drops any <prefix>_N schema not in `keep`, left by a run with more workers. Other prefixes'
// schemas belong to other checkouts' runs, and the schema named by the prefix alone to the browser
// tests, so both are left alone.
export async function dropStaleTestSchemas(url: string, prefix: string, keep: string[]): Promise<void> {
  if (!isTestSchema(prefix)) throw new Error(`Refusing to drop schemas with prefix "${prefix}"`)
  const sql = postgres(url, { max: 1, onnotice: () => {} })
  try {
    const stale = await sql`select nspname from pg_namespace where nspname ~ ${`^${prefix}_[0-9]+$`} and nspname <> all(${keep})`
    // The pattern above allows only safe names, so quoting is enough.
    for (const { nspname } of stale) await sql.unsafe(`drop schema "${nspname}" cascade`)
  } finally {
    await sql.end()
  }
}
