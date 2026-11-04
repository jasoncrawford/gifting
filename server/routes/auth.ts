import { randomUUID } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { ensureAuthUser } from '../auth/session.js'
import { now } from '../clock.js'
import { clientIp, HttpError, notFound, parseEmail, readJson } from '../http.js'
import { mutate } from '../mutate.js'
import { LoginToken, safeNext } from '../models/login-token.js'
import { Person } from '../models/person.js'
import { RateLimit } from '../models/rate-limit.js'
import { anonClient, service } from '../supabase.js'
import '../email/templates/sign-in.js'

export const authRoutes = new Hono()

const HOUR = 3600
const PER_ADDRESS = 5
const PER_IP = 30
const PER_PERSON = 5

// The same answer whatever happened, so these routes reveal nothing.
const SENT = { ok: true, message: "If that address has an account, we've sent a link." }

async function sendSignIn(personId: string, next: string, at: Date): Promise<void> {
  await mutate(
    (ctx) =>
      ctx.queueEmail({
        personId,
        kind: 'sign_in',
        dedupeKey: `sign_in:${personId}:${randomUUID()}`,
        payload: { purpose: 'sign_in', next },
        sendNow: true,
      }),
    { now: at },
  )
}

// Both counters always tick; the request is allowed only if neither is over.
async function withinLimits(scope: string, email: string, c: Context, at: Date): Promise<boolean> {
  const byAddress = await RateLimit.hit(`${scope}:address:${email.toLowerCase()}`, PER_ADDRESS, HOUR, at)
  const byIp = await RateLimit.hit(`${scope}:ip:${clientIp(c)}`, PER_IP, HOUR, at)
  return byAddress && byIp
}

authRoutes.post('/request-link', async (c) => {
  const body = await readJson(c)
  const email = parseEmail(body.email)
  const at = now()
  if (await withinLimits('request-link', email, c, at)) {
    const person = await Person.findByEmail(email)
    if (person) await sendSignIn(person.id, safeNext(body.next), at)
  }
  return c.json(SENT)
})

// Clicking the mailed link confirms the email, so this needs no password and
// creates no session itself.
authRoutes.post('/signup', async (c) => {
  const body = await readJson(c)
  const email = parseEmail(body.email)
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 100) throw new HttpError(400, { error: 'Enter your name.' })
  const at = now()
  if (await withinLimits('signup', email, c, at)) {
    // An existing person keeps their name: the form can't rename anyone.
    const person = await Person.ensure({ name, email })
    await sendSignIn(person.id, '/', at)
  }
  return c.json(SENT)
})

// Called by a browser page, never by the mail itself, so a scanner fetching the
// link does nothing.
authRoutes.post('/exchange', async (c) => {
  const body = await readJson(c)
  const token = typeof body.token === 'string' ? body.token : ''
  const at = now()
  const row = token ? await LoginToken.find(token, 'email_link') : null
  if (!row) return notFound(c)
  if (row.isExpired(at)) return c.json({ expired: true }, 410)
  const person = await Person.get(row.personId)
  if (!person?.email) return notFound(c)

  await ensureAuthUser(person)
  // Supabase mints a one-time hash for the address, and a separate client trades it for a session.
  const link = await service.auth.admin.generateLink({ type: 'magiclink', email: person.email })
  const hashed = link.data?.properties?.hashed_token
  if (!hashed) throw new Error(`generateLink failed: ${link.error?.message}`)
  const { data, error } = await anonClient().auth.verifyOtp({ token_hash: hashed, type: 'email' })
  if (error || !data.session) throw new Error(`verifyOtp failed: ${error?.message}`)
  return c.json({
    access_token: data.session.access_token,
    refresh_token: data.session.refresh_token,
    next: row.next,
  })
})

// An expired (or current) link's owner gets a fresh one. No address is accepted,
// and an unknown token looks the same as a known one.
authRoutes.post('/resend', async (c) => {
  const body = await readJson(c)
  const token = typeof body.token === 'string' ? body.token : ''
  const row = token ? await LoginToken.find(token, 'email_link') : null
  if (row) {
    const at = now()
    if (await RateLimit.hit(`resend:person:${row.personId}`, PER_PERSON, HOUR, at)) {
      await sendSignIn(row.personId, row.next, at)
    }
  }
  return c.json(SENT)
})
