import postgres, { type TransactionSql } from 'postgres'
import { env } from './env.js'

// prepare: false keeps this compatible with the transaction-mode pooler.
export const sql = postgres(env.DATABASE_URL, {
  prepare: false,
  connection: { search_path: env.DB_SCHEMA },
})

export function withTx<T>(fn: (tx: TransactionSql) => Promise<T>): Promise<T> {
  return sql.begin((tx) => fn(tx)) as Promise<T>
}
