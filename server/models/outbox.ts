import { sql, type Db } from '../db.js'

const MINUTE = 60_000
// The wait after each failed attempt. Together they span more than 24 hours, so an outage, a bad key
// or a run of 429s costs a delay rather than the mail.
const RETRY_DELAYS_MS = [5, 30, 120, 360, 960].map((m) => m * MINUTE)

// A row stops being retried after this many attempts.
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1

// When a row whose attempt number `attempt` (counting from 1) has just started may next be tried.
export function nextAttemptAt(attempt: number, now: Date): Date {
  const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length) - 1]
  return new Date(now.getTime() + delay)
}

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

  // Clears a row that will never send, so the same mail can be queued again. A row that has gone out
  // or still can is left alone, and its key keeps deduping.
  static async removeDead(dedupeKey: string, db: Db = sql): Promise<void> {
    await db`
      delete from email_outbox
      where dedupe_key = ${dedupeKey} and sent_at is null
        and (dropped_at is not null or attempts >= ${MAX_ATTEMPTS})`
  }

  // How many change-of-mind mails about this idea each of these people has had queued since `since`.
  // One statement, however many people. A person with none is absent.
  static async changeOfMindCounts(ideaId: string, personIds: string[], since: Date, db: Db): Promise<Map<string, number>> {
    if (personIds.length === 0) return new Map()
    const rows = await db<{ person_id: string; n: number }[]>`
      select person_id, count(*)::int as n from email_outbox
      where kind = 'change_of_mind' and payload->>'ideaId' = ${ideaId}
        and person_id = any(${personIds}::uuid[]) and created_at > ${since}
      group by person_id`
    return new Map(rows.map((r) => [r.person_id, r.n]))
  }
}
