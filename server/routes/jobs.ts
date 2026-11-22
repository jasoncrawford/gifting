import { createHash, timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { now } from '../clock.js'
import { env } from '../env.js'
import { HttpError, notFound } from '../http.js'
import { runDigests } from '../jobs/digests.js'
import { runOutbox } from '../jobs/outbox.js'
import type { JobOptions, JobResult } from '../jobs/options.js'
import { runReminders } from '../jobs/reminders.js'
import { runRollover } from '../jobs/rollover.js'

export const jobRoutes = new Hono()

// Each run stops starting new work after this, leaving the rest for the next run. A send that starts
// at the last moment can take up to SEND_TIMEOUT_MS, so the two together stay inside the function's
// time limit (vercel.json) with room to answer.
export const BUDGET_MS = 14_000

// A Map, so no name can reach anything on Object.prototype.
const JOBS = new Map<string, (at: Date, opts: JobOptions) => Promise<JobResult>>([
  ['outbox', runOutbox],
  ['digests', runDigests],
  ['reminders', runReminders],
  ['rollover', runRollover],
])

// Whether the header is `Bearer <secret>`. Both sides are hashed first, so the comparison takes the
// same time whatever either looks like. An empty secret authorizes nothing.
export function cronAuthorized(header: string | undefined, secret: string): boolean {
  if (!secret) return false
  const given = /^Bearer (.+)$/i.exec(header ?? '')?.[1]
  if (given === undefined) return false
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(given), digest(secret))
}

// Vercel's cron makes GET requests with the secret in the Authorization header; POST is for a person
// running one by hand. The time is the server's own, never anything the request says.
jobRoutes.on(['GET', 'POST'], '/:name', async (c) => {
  if (!cronAuthorized(c.req.header('authorization'), env.CRON_SECRET)) throw new HttpError(401, { error: 'Sign in to continue.' })
  const job = JOBS.get(c.req.param('name'))
  if (!job) return notFound(c)
  return c.json({ ok: true, ...(await job(now(), { deadline: Date.now() + BUDGET_MS })) })
})
