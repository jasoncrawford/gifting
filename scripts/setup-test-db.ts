import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import postgres from 'postgres'

// Rebuilds schema `test` from supabase/migrations, in name order, each file
// with search_path=test (so migrations must not qualify app tables with
// `public.`). Migrations touching global objects (realtime publication,
// storage buckets, ...) are re-run on every call, so they must be idempotent.
const url = process.env.DATABASE_URL
if (!url) throw new Error('Missing environment variable DATABASE_URL')

const dir = path.resolve(import.meta.dirname, '../supabase/migrations')
const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()

const sql = postgres(url, { max: 1, onnotice: () => {} })
try {
  await sql.unsafe('drop schema if exists test cascade')
  await sql.unsafe('create schema test')
  for (const file of files) {
    const text = await readFile(path.join(dir, file), 'utf8')
    await sql.begin(async (tx) => {
      await tx.unsafe('set local search_path = test')
      await tx.unsafe(text)
    })
    console.log(`applied ${file}`)
  }
  console.log(`test schema ready (${files.length} migrations)`)
} finally {
  await sql.end()
}
