import postgres, { type Sql, type TransactionSql } from 'postgres'
import { env } from './env.js'

// prepare: false keeps this compatible with the transaction-mode pooler.
export const sql = postgres(env.DATABASE_URL, {
  prepare: false,
  connection: { search_path: env.DB_SCHEMA },
  // Each function instance has its own pool. A frozen instance must not sit on pooler connections.
  max: env.DB_POOL_MAX,
  idle_timeout: 20,
  // The default waits 30s for a connection, as long as the function may run: a stuck connect would
  // hang the page until Vercel cut it off. Failing sooner lets the browser's retry try again.
  connect_timeout: 10,
  // Calendar dates stay 'YYYY-MM-DD' strings: they have no time zone.
  types: { date: { to: 1082, from: [1082], serialize: (x: string) => x, parse: (x: string) => x } },
})

export function withTx<T>(fn: (tx: TransactionSql) => Promise<T>): Promise<T> {
  return sql.begin((tx) => fn(tx)) as Promise<T>
}

// Postgres's code for a row that would break a unique index.
export const UNIQUE_VIOLATION = '23505'

// Models take a plain connection or a transaction.
export type Db = Sql | TransactionSql
