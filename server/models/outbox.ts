import { sql, type Db } from '../db.js'

// A row stops being retried after this many attempts.
export const MAX_ATTEMPTS = 5

export class Outbox {
  // Of these dedupe keys, the ones whose mail has gone out or still can: sent, or neither sent nor
  // dropped nor out of attempts. A queued mail may still send, so what it says is left out of a digest.
  static async onItsWay(keys: string[], db: Db = sql): Promise<Set<string>> {
    if (keys.length === 0) return new Set()
    const rows = await db<{ dedupe_key: string }[]>`
      select dedupe_key from email_outbox
      where dedupe_key in ${db(keys)}
        and (sent_at is not null or (dropped_at is null and attempts < ${MAX_ATTEMPTS}))`
    return new Set(rows.map((r) => r.dedupe_key))
  }
}
