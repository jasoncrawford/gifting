import { randomUUID } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { afterResponse, atLeast } from '../background.js'
import { verifyPassword } from '../auth/password.js'
import { issueSession, optionalViewer } from '../auth/session.js'
import { now } from '../clock.js'
import { sql } from '../db.js'
import { flushOutbox } from '../email/outbox.js'
import { clientIp, HttpError, notFound, parseEmail, readJson } from '../http.js'
import { mutate } from '../mutate.js'
import { safeNext } from '../models/login-token.js'
import { Person } from '../models/person.js'
import { RateLimit } from '../models/rate-limit.js'

export const authRoutes = new Hono()

const HOUR = 3600
const PER_ADDRESS = 5
const PER_IP = 30
const PER_PERSON = 5
// Every sign-in request path takes at least this long, whatever it did.
const FLOOR_MS = 400

// The same answer whatever happened, so these routes reveal nothing.
const SENT = { ok: true, message: "If that address has an account, we've sent a link." }

// Queues the mail and sends it after the response, so the time a send takes
// can't show whether an address has an account.
async function sendSignIn(personId: string, next: string, at: Date): Promise<void> {
  const dedupeKey = `sign_in:${personId}:${randomUUID()}`
  await mutate(
    (ctx) =>
      ctx.queueEmail({ personId, kind: 'sign_in', dedupeKey, payload: { purpose: 'sign_in', next } }),
    { now: at },
  )
  afterResponse(
    sql`select id from email_outbox where dedupe_key = ${dedupeKey}`.then(([row]) =>
      row ? flushOutbox(1, at, { ids: [row.id] }) : undefined,
    ),
  )
}

// Both counters always tick; the request is allowed only if neither is over.
async function withinLimits(scope: string, email: string, c: Context, at: Date): Promise<boolean> {
  const byAddress = await RateLimit.hit(`${scope}:address:${email.toLowerCase()}`, PER_ADDRESS, HOUR, at)
  const byIp = await RateLimit.hit(`${scope}:ip:${clientIp(c)}`, PER_IP, HOUR, at)
  return byAddress && byIp
}

authRoutes.post('/request-link', (c) =>
  atLeast(FLOOR_MS, async () => {
    const body = await readJson(c)
    const email = parseEmail(body.email)
    const at = now()
    if (await withinLimits('request-link', email, c, at)) {
      const person = await Person.findByEmail(email)
      if (person) await sendSignIn(person.id, safeNext(body.next), at)
    }
    return c.json(SENT)
  }),
)

// Clicking the mailed link confirms the email, so this needs no password and
// creates no session itself. A name typed here only becomes a new person's name;
// an existing person is never renamed, and mail never repeats it.
authRoutes.post('/signup', (c) =>
  atLeast(FLOOR_MS, async () => {
    const body = await readJson(c)
    const email = parseEmail(body.email)
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.length > 100) throw new HttpError(400, { error: 'Enter your name.' })
    const at = now()
    if (await withinLimits('signup', email, c, at)) {
      const person = await Person.ensure({ name, email })
      await sendSignIn(person.id, '/', at)
    }
    return c.json(SENT)
  }),
)

// Called by a browser page, never by the mail itself, so a scanner fetching the
// link does nothing. A bearer token is optional: see below.
authRoutes.post('/exchange', async (c) => {
  const body = await readJson(c)
  const token = typeof body.token === 'string' ? body.token : ''
  // Checking the bearer token takes time, so the link and its owner are read after it, together.
  const viewer = await optionalViewer(c)
  const at = now()
  const link = token ? await Person.forEmailLink(token) : null
  if (!link) return notFound(c)
  // No longer the owner's address: the holder read a mailbox that isn't this account's.
  if (!link.bound) return c.json({ expired: true }, 410)
  // Already signed in as the link's owner: there is nothing to exchange, even if the link has expired.
  if (viewer?.id === link.person.id) return c.json({ next: link.next, sameUser: true })
  if (link.expiresAt.getTime() <= at.getTime()) return c.json({ expired: true }, 410)
  // From the same read as the check, so the session is for the address the link was mailed to,
  // whatever has changed since.
  return c.json({ ...(await issueSession(link.person)), next: link.next })
})

// An expired (or current) link's owner gets a fresh one, at the address they have now. No address is
// accepted, and an unknown token looks the same as a known one.
authRoutes.post('/resend', (c) =>
  atLeast(FLOOR_MS, async () => {
    const body = await readJson(c)
    const token = typeof body.token === 'string' ? body.token : ''
    const link = token ? await Person.forEmailLink(token) : null
    if (link?.person.email) {
      const at = now()
      if (await RateLimit.hit(`resend:person:${link.person.id}`, PER_PERSON, HOUR, at)) {
        await sendSignIn(link.person.id, link.next, at)
      }
    }
    return c.json(SENT)
  }),
)

const PASSWORD_WINDOW = 15 * 60
const WRONG = { error: 'That email or password is not right.' }

// Password sign-in. Passwords live in people.password_hash, never in Supabase Auth.
// Limits count every attempt, so they say nothing about whether an address exists,
// and an unknown address does the same hashing work as a wrong password.
authRoutes.post('/password', async (c) => {
  const body = await readJson(c)
  const email = parseEmail(body.email)
  const password = typeof body.password === 'string' ? body.password : ''
  const at = now()
  const byAddress = await RateLimit.hit(`password:address:${email.toLowerCase()}`, 10, PASSWORD_WINDOW, at)
  const byIp = await RateLimit.hit(`password:ip:${clientIp(c)}`, 50, PASSWORD_WINDOW, at)
  if (!byAddress || !byIp) throw new HttpError(429, { error: 'Too many attempts. Try again later.' })

  const person = await Person.findByEmail(email)
  const ok = await verifyPassword(person?.passwordHash ?? null, password)
  if (!person || !ok) throw new HttpError(401, WRONG)
  return c.json(await issueSession(person))
})
