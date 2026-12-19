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
import { LoginToken, safeNext } from '../models/login-token.js'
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
const SIGNUP_SENT = { ok: true, message: "We've sent you a link. Open it to finish creating your account." }

// Where a sign-up link lands: the page that asks for a name and photo.
const WELCOME = '/welcome'

type LinkMail =
  | { kind: 'sign_in'; next: string; alreadyHadAccount?: boolean }
  | { kind: 'sign_up'; next: string }

// Queues the mail and sends it after the response, so the time a send takes
// can't show whether an address has an account.
async function sendLink(personId: string, mail: LinkMail, at: Date): Promise<void> {
  const dedupeKey = `${mail.kind}:${personId}:${randomUUID()}`
  const payload =
    mail.kind === 'sign_in'
      ? { purpose: 'sign_in', next: mail.next, ...(mail.alreadyHadAccount ? { alreadyHadAccount: true } : {}) }
      : { next: mail.next }
  await mutate((ctx) => ctx.queueEmail({ personId, kind: mail.kind, dedupeKey, payload }), { now: at })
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
      if (person) await sendLink(person.id, { kind: 'sign_in', next: safeNext(body.next) }, at)
    }
    return c.json(SENT)
  }),
)

// Sign-up asks only for an address. Clicking the mailed link confirms it, so this needs no password
// and creates no session itself; the name and photo are asked for after, on the welcome page. Someone
// who has never signed in (new, or invited by someone) gets a sign-up mail; an address that already
// has an account gets a sign-in link that says so. The answer is the same either way.
authRoutes.post('/signup', (c) =>
  atLeast(FLOOR_MS, async () => {
    const body = await readJson(c)
    const email = parseEmail(body.email)
    const at = now()
    if (await withinLimits('signup', email, c, at)) {
      const person = await Person.ensure({ name: '', email })
      await sendLink(
        person.id,
        person.hasSignedIn ? { kind: 'sign_in', next: '/', alreadyHadAccount: true } : { kind: 'sign_up', next: WELCOME },
        at,
      )
    }
    return c.json(SIGNUP_SENT)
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
  return c.json(await signIn(link.person, link.next, at))
})

// A session for someone who has shown they read mail sent to their address, by its link or its code.
// Finishing a sign-up also gets a token that can set a password, which the welcome page offers: the
// mail went only to someone who asked for an account at this address, like the link settings mails.
// Invitees get none, since an invitation can be forwarded. Asked before the session is issued, since
// that marks the person as signed in.
async function signIn(person: Person, next: string, at: Date) {
  const signingUp = !person.hasSignedIn && next === WELCOME
  const session = await issueSession(person)
  const sensitiveToken = signingUp
    ? await LoginToken.create({ personId: person.id, purpose: 'sensitive', next: '/', now: at, sentTo: person.email! })
    : undefined
  return { ...session, next, ...(sensitiveToken ? { sensitiveToken } : {}) }
}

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
        // A sign-up link that expired before it was used is sent again as one.
        const signingUp = !link.person.hasSignedIn && link.next === WELCOME
        await sendLink(link.person.id, { kind: signingUp ? 'sign_up' : 'sign_in', next: link.next }, at)
      }
    }
    return c.json(SENT)
  }),
)

const DAY = 24 * HOUR
const WRONG_CODE = { error: "That code isn't right, or it has expired. Check the newest email we sent." }

// A code from a sign-in or sign-up mail, typed into an app the mail's link can't open. Six digits
// can be guessed, so every try counts against the address, by the hour and by the day, and only
// the person's newest code works. A wrong code and an unknown address get the same answer, in the
// same time.
authRoutes.post('/code', (c) =>
  atLeast(FLOOR_MS, async () => {
    const body = await readJson(c)
    const email = parseEmail(body.email)
    const code = typeof body.code === 'string' ? body.code.replace(/\D/g, '') : ''
    const at = now()
    const key = email.toLowerCase()
    const byHour = await RateLimit.hit(`code:address:${key}`, 5, HOUR, at)
    const byDay = await RateLimit.hit(`code:address-day:${key}`, 10, DAY, at)
    const byIp = await RateLimit.hit(`code:ip:${clientIp(c)}`, PER_IP, HOUR, at)
    if (!byHour || !byDay || !byIp) throw new HttpError(429, { error: 'Too many tries. Use the link in the email, or try again later.' })

    const person = code.length === 6 ? await Person.findByEmail(email) : null
    const used = person ? await LoginToken.consumeCode(person.id, code, at) : null
    if (!person || !used) throw new HttpError(400, WRONG_CODE)
    return c.json(await signIn(person, used.next, at))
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
