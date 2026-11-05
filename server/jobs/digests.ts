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

// A day's window ends at 14:00 UTC, the first hourly run, however late the run that makes it. Later
// runs the same day only catch up on a digest that was missed, so what a person gets doesn't depend on
// which run got there first.
const WINDOW_END_HOUR_UTC = 14
// The window stops this far before its end. Activity is stamped when its request starts (mutate's
// ctx.now), and commits after, so it can become visible after a window that includes its time has
// been read, and then fall behind last_digest_at for good. The margin must exceed how long a request
// can run: the function's maxDuration, 30 seconds (vercel.json).
const MARGIN_MS = 60_000

// Queues the day's digests. Each is one row in the outbox, keyed by person, event and date, so a
// second run the same day, or one that overlaps, queues nothing more. The row holds only the window,
// from the person's last digest (or when they joined) to the end of the day's window; the text is made when it is sent, and
// last_digest_at moves then, so a digest that doesn't go out loses nothing. Stops at the deadline and
// leaves the rest for the next run: members already done are skipped by their keys.
export async function runDigests(now: Date, opts: JobOptions = {}): Promise<JobResult> {
  const { deadline = Infinity, eventIds } = opts
  const day = today(now)
  const until = new Date(Math.min(Date.parse(`${day}T${String(WINDOW_END_HOUR_UTC).padStart(2, '0')}:00:00Z`), now.getTime()) - MARGIN_MS)
  let queued = 0
  let after = { eventId: NIL, personId: NIL }
  for (;;) {
    if (Date.now() >= deadline) return { queued, done: false }
    const batch = await Member.digestCandidates({ day, until, after, limit: BATCH, eventIds })
    if (batch.length === 0) return { queued, done: true }
    for (const c of batch) {
      if (Date.now() >= deadline) return { queued, done: false }
      // One person's failure is logged and left for the next run, so it can't keep the rest from theirs.
      try {
        const [person, event] = await Promise.all([Person.get(c.personId), Event.getLive(c.eventId)])
        const content = person && event ? await digestFor(person, event, c.since, now, until) : null
        if (!content) continue
        const id = await queueOutbox(sql, {
          personId: c.personId,
          kind: 'digest',
          dedupeKey: `digest:${c.personId}:${c.eventId}:${day}`,
          payload: { eventId: c.eventId, since: c.since.toISOString(), until: until.toISOString() },
        })
        if (id) queued++
      } catch (err) {
        console.error(`digest for ${c.personId} in ${c.eventId} not queued:`, err)
      }
    }
    after = { eventId: batch[batch.length - 1].eventId, personId: batch[batch.length - 1].personId }
  }
}
