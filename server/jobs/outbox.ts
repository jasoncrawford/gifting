import { flushOutbox } from '../email/outbox.js'
import type { JobOptions, JobResult } from './options.js'

const BATCH = 25

// Sends what is waiting in the outbox, in batches, until it is empty or time is up. A batch that had
// a failure ends the run: the failed rows are tried again by the next one, not at once, so a provider
// that is down doesn't use up all of a row's attempts in one go.
export async function runOutbox(now: Date, opts: JobOptions = {}): Promise<JobResult> {
  const { deadline = Infinity } = opts
  const total = { sent: 0, dropped: 0, failed: 0 }
  for (;;) {
    if (Date.now() >= deadline) return { ...total, done: false }
    const r = await flushOutbox(BATCH, now, { deadline })
    total.sent += r.sent
    total.dropped += r.dropped
    total.failed += r.failed
    if (r.failed > 0 || r.sent + r.dropped < BATCH) return { ...total, done: r.failed === 0 }
  }
}
