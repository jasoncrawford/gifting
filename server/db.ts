import postgres, { type Sql, type TransactionSql } from 'postgres'
import { env } from './env.js'

// prepare: false keeps this compatible with the transaction-mode pooler.
export const sql = postgres(env.DATABASE_URL, {
  prepare: false,
  connection: { search_path: env.DB_SCHEMA },
  // Calendar dates stay 'YYYY-MM-DD' strings: they have no time zone.
  types: { date: { to: 1082, from: [1082], serialize: (x: string) => x, parse: (x: string) => x } },
})

export function withTx<T>(fn: (tx: TransactionSql) => Promise<T>): Promise<T> {
  return sql.begin((tx) => fn(tx)) as Promise<T>
}

// Models take a plain connection or a transaction.
export type Db = Sql | TransactionSql
