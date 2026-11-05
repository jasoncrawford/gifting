import { today } from '../../shared/calendar/dates.js'
import { sql } from '../db.js'
import { digestFor } from '../email/digest.js'
import { queueOutbox } from '../email/outbox.js'
import { Event } from '../models/event.js'
import { Member } from '../models/member.js'
import { Person } from '../models/person.js'
import type { JobOptions, JobResult } from './options.js'

const BATCH = 25
const NIL = '00000000-0000-0000-0000-000000000000'

// Queues the day's digests. Each is one row in the outbox, keyed by person, event and date, so a
// second run the same day, or one that overlaps, queues nothing more. The row holds only the window,
// from the person's last digest (or when they joined) to now; the text is made when it is sent, and
// last_digest_at moves then, so a digest that doesn't go out loses nothing. Stops at the deadline and
// leaves the rest for the next run: members already done are skipped by their keys.
export async function runDigests(now: Date, opts: JobOptions = {}): Promise<JobResult> {
  const { deadline = Infinity, eventIds } = opts
  const day = today(now)
  let queued = 0
  let after = { eventId: NIL, personId: NIL }
  for (;;) {
    if (Date.now() >= deadline) return { queued, done: false }
    const batch = await Member.digestCandidates({ day, until: now, after, limit: BATCH, eventIds })
    if (batch.length === 0) return { queued, done: true }
    for (const c of batch) {
      if (Date.now() >= deadline) return { queued, done: false }
      const [person, event] = await Promise.all([Person.get(c.personId), Event.getLive(c.eventId)])
      const content = person && event ? await digestFor(person, event, c.since, now, now) : null
      if (!content) continue
      const id = await queueOutbox(sql, {
        personId: c.personId,
        kind: 'digest',
        dedupeKey: `digest:${c.personId}:${c.eventId}:${day}`,
        payload: { eventId: c.eventId, since: c.since.toISOString(), until: now.toISOString() },
      })
      if (id) queued++
    }
    after = { eventId: batch[batch.length - 1].eventId, personId: batch[batch.length - 1].personId }
  }
}
