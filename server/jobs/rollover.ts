import { addDays, nextDate, parseRecurrence, today } from '../../shared/calendar/dates.js'
import { mutate } from '../mutate.js'
import { Event } from '../models/event.js'
import { Occurrence } from '../models/occurrence.js'
import type { JobOptions, JobResult } from './options.js'

const BATCH = 25
const NIL = '00000000-0000-0000-0000-000000000000'

// The day after a recurring event's date, its next occurrence is made: empty, with the same people,
// because the list belongs to the event. If days were missed it is the first date still to come, so
// a catch-up never makes occurrences that would already be over. A one-time event, one whose repeating
// has been stopped and a deleted one get nothing. Running again, or at once, makes nothing more:
// there is one occurrence for each event and date.
export async function runRollover(now: Date, opts: JobOptions = {}): Promise<JobResult> {
  const { deadline = Infinity, eventIds } = opts
  const day = today(now)
  let created = 0
  let afterId = NIL
  for (;;) {
    if (Date.now() >= deadline) return { created, done: false }
    const batch = await Event.dueRollover({ today: day, afterId, limit: BATCH, eventIds })
    if (batch.length === 0) return { created, done: true }
    for (const { event } of batch) {
      if (Date.now() >= deadline) return { created, done: false }
      const rule = parseRecurrence(event.recurrence)
      if (!rule || rule.type === 'none') {
        console.warn(`event ${event.id} has a repeating rule that can't be read; no occurrence made`)
        continue
      }
      // The first date that is today or later.
      const date = nextDate(rule, addDays(day, -1))
      try {
        let made = false
        await mutate(async (ctx) => {
          if (!(await Occurrence.createNext(event.id, date, now, ctx.tx))) return
          made = true
          // Only the event changed: its people see the page's next occasion on their next fetch.
          ctx.signal({ kind: 'event_changed', eventId: event.id, actorId: event.creatorId, idea: null })
        }, { now })
        if (made) created++
      } catch (err) {
        // Left for the next run; the events after it still get theirs.
        console.error(`rollover of event ${event.id} failed:`, err)
      }
    }
    afterId = batch[batch.length - 1].event.id
  }
}
