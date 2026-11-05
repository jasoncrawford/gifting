import { addDays, today } from '../../shared/calendar/dates.js'
import { withTx } from '../db.js'
import { queueOutbox } from '../email/outbox.js'
import { Member } from '../models/member.js'
import { Occurrence } from '../models/occurrence.js'
import type { JobOptions, JobResult } from './options.js'

const BATCH = 20
// Days before the date. The same number is the least notice an occurrence must have been made with.
const LEAD_DAYS = 30

// Sends each occurrence's reminder once, to every current participant, on the first run from 30 days
// out, so a run that was missed catches up. An occurrence made less than 30 days before its date
// never gets one. The occurrence is claimed by setting reminded_at in the same transaction that
// queues the mail, so it is all queued or not at all, and a run that overlaps skips it.
export async function runReminders(now: Date, opts: JobOptions = {}): Promise<JobResult> {
  const { deadline = Infinity, eventIds } = opts
  const day = today(now)
  let queued = 0
  // Occurrences that failed in this run: they are left for the next, and not tried again in this one.
  const failed: string[] = []
  for (;;) {
    if (Date.now() >= deadline) return { queued, done: false }
    const due = await Occurrence.dueReminders({ from: day, to: addDays(day, LEAD_DAYS), lead: LEAD_DAYS, limit: BATCH, eventIds, exclude: failed })
    if (due.length === 0) return { queued, done: true }
    for (const occurrence of due) {
      if (Date.now() >= deadline) return { queued, done: false }
      try {
        queued += await withTx(async (tx) => {
          if (!(await occurrence.markReminded(now, tx))) return 0
          let n = 0
          for (const personId of await Member.mailable(occurrence.eventId, tx)) {
            const id = await queueOutbox(tx, {
              personId,
              kind: 'reminder',
              dedupeKey: `reminder:${occurrence.id}:${personId}`,
              payload: { occurrenceId: occurrence.id },
            })
            if (id) n++
          }
          return n
        })
      } catch (err) {
        failed.push(occurrence.id)
        console.error(`reminder for occurrence ${occurrence.id} not queued:`, err)
      }
    }
  }
}
