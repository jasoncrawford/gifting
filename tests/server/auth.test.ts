import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../server/app.js'
import { setClockForTest } from '../../server/clock.js'
import { sql } from '../../server/db.js'
import { env } from '../../server/env.js'
import { clearTestMail, readTestMail, type SentMail } from '../../server/email/mailer.js'
import { linkFor } from '../../server/auth/links.js'
import { ensureAuthUser } from '../../server/auth/session.js'
import { LoginToken } from '../../server/models/login-token.js'
import { Person } from '../../server/models/person.js'
import { RateLimit } from '../../server/models/rate-limit.js'
import { anonClient, service } from '../../server/supabase.js'
import { christmasFixture } from './helpers/fixtures.js'

const DAY = 24 * 60 * 60 * 1000
const uniq = () => randomUUID().slice(0, 8)
const addr = (tag = 'p') => `${tag}-${uniq()}@example.test`
const ip = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip(), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, text, json }
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

async function newPerson(name = 'Pat', email: string | null = addr()) {
  const [row] = await sql`insert into people (name, email) values (${name}, ${email}) returning id`
  return { id: row.id as string, email: email as string, name }
}
const personRow = async (id: string) => (await sql`select * from people where id = ${id}`)[0]

// Mints a session by the real email-link path.
async function sessionFor(personId: string, now = new Date()) {
  const link = await linkFor(personId, '/', now)
  const token = new URL(link).pathname.split('/').pop()!
  const res = await call('POST', '/auth/exchange', { token })
  expect(res.status).toBe(200)
  return res.json.access_token as string
}

const mailTo = (mail: SentMail[], to: string) => mail.filter((m) => m.to === to)
const tokenIn = (m: SentMail) => /\/l\/([\w-]+)/.exec(m.text)![1]
const sensitiveIn = (m: SentMail) => /sensitive=([\w-]+)/.exec(m.text)![1]

async function sensitiveToken(personId: string, now = new Date()) {
  return LoginToken.create({ personId, purpose: 'sensitive', next: '/', now })
}

let errors: ReturnType<typeof vi.spyOn>
beforeEach(async () => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  setClockForTest()
  await clearTestMail()
})
afterEach(() => {
  errors.mockRestore()
  vi.restoreAllMocks()
  setClockForTest()
})

describe('email links', () => {
  it('works on day 29 and repeatedly, but exchange returns 410 on day 31', async () => {
    const p = await newPerson()
    const t0 = new Date()
    const link = await linkFor(p.id, '/events/1', t0)
    expect(link.startsWith(`${env.APP_URL}/l/`)).toBe(true)
    expect(new URL(link).searchParams.get('next')).toBe('/events/1')
    const token = new URL(link).pathname.split('/').pop()!

    setClockForTest(() => new Date(t0.getTime() + 29 * DAY))
    for (let i = 0; i < 2; i++) {
      const res = await call('POST', '/auth/exchange', { token })
      expect(res.status).toBe(200)
      expect(res.json.next).toBe('/events/1')
      expect(res.json.access_token).toBeTruthy()
      expect(res.json.refresh_token).toBeTruthy()
    }
    setClockForTest(() => new Date(t0.getTime() + 31 * DAY))
    const late = await call('POST', '/auth/exchange', { token })
    expect(late.status).toBe(410)
    expect(late.json).toEqual({ expired: true })
  })

  it('stores only a hash of the token', async () => {
    const p = await newPerson()
    const link = await linkFor(p.id, '/', new Date())
    const token = new URL(link).pathname.split('/').pop()!
    const rows = await sql`select * from login_tokens where person_id = ${p.id}`
    expect(rows).toHaveLength(1)
    expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(rows[0])).not.toContain(token)
  })

  it('returns the standard 404 for an unknown token, same as an unknown route', async () => {
    const res = await call('POST', '/auth/exchange', { token: 'nope' })
    const other = await call('GET', '/no-such-route')
    expect(res.status).toBe(404)
    expect(other.status).toBe(404)
    expect(res.text).toBe(other.text)
  })

  it('creates the auth user on first use and links it to the person', async () => {
    const p = await newPerson()
    expect((await personRow(p.id)).auth_user_id).toBeNull()
    const access = await sessionFor(p.id)
    const row = await personRow(p.id)
    expect(row.auth_user_id).toBeTruthy()
    const { data } = await service.auth.admin.getUserById(row.auth_user_id)
    expect(data.user?.email).toBe(p.email.toLowerCase())
    expect(data.user?.email_confirmed_at).toBeTruthy()
    // A second link reuses the same auth user.
    await sessionFor(p.id)
    expect((await personRow(p.id)).auth_user_id).toBe(row.auth_user_id)
    expect((await call('GET', '/account', undefined, bearer(access))).status).toBe(200)
  })

  it('refuses a sensitive token at exchange', async () => {
    const p = await newPerson()
    const token = await sensitiveToken(p.id)
    expect((await call('POST', '/auth/exchange', { token })).status).toBe(404)
  })
})

describe('resend', () => {
  it('mails the owner of an expired token a fresh link with the same next, and takes no address', async () => {
    const p = await newPerson()
    const other = addr('other')
    const t0 = new Date()
    const token = new URL(await linkFor(p.id, '/events/9', t0)).pathname.split('/').pop()!
    setClockForTest(() => new Date(t0.getTime() + 40 * DAY))
    const res = await call('POST', '/auth/resend', { token, email: other, to: other })
    expect(res.status).toBe(200)
    const mail = await readTestMail()
    expect(mailTo(mail, other)).toHaveLength(0)
    const mine = mailTo(mail, p.email)
    expect(mine).toHaveLength(1)
    // The fresh link works and leads to the same place.
    setClockForTest(() => new Date(t0.getTime() + 40 * DAY))
    const ex = await call('POST', '/auth/exchange', { token: tokenIn(mine[0]) })
    expect(ex.status).toBe(200)
    expect(ex.json.next).toBe('/events/9')
  })

  it('answers an unknown token like a known one, and sends nothing', async () => {
    const p = await newPerson()
    const token = new URL(await linkFor(p.id, '/', new Date())).pathname.split('/').pop()!
    const known = await call('POST', '/auth/resend', { token })
    const unknown = await call('POST', '/auth/resend', { token: 'nope' })
    expect(unknown.status).toBe(200)
    expect(unknown.text).toBe(known.text)
    expect(await readTestMail()).toHaveLength(1)
  })

  it('does not resend for a sensitive token, and limits a person to 5 an hour', async () => {
    const p = await newPerson()
    const s = await sensitiveToken(p.id)
    expect((await call('POST', '/auth/resend', { token: s })).status).toBe(200)
    expect(await readTestMail()).toHaveLength(0)
    const token = new URL(await linkFor(p.id, '/', new Date())).pathname.split('/').pop()!
    for (let i = 0; i < 7; i++) expect((await call('POST', '/auth/resend', { token })).status).toBe(200)
    expect(await readTestMail()).toHaveLength(5)
  })
})

describe('request-link', () => {
  it('returns an identical body for known and unknown addresses, mailing only the known one', async () => {
    const p = await newPerson()
    const ghost = addr('ghost')
    const known = await call('POST', '/auth/request-link', { email: p.email.toUpperCase() })
    const unknown = await call('POST', '/auth/request-link', { email: ghost })
    expect(known.status).toBe(200)
    expect(unknown.status).toBe(200)
    expect(unknown.text).toBe(known.text)
    const mail = await readTestMail()
    expect(mailTo(mail, p.email)).toHaveLength(1)
    expect(mailTo(mail, ghost)).toHaveLength(0)
    expect(mail[0].subject).toMatch(/sign/i)
  })

  it('limits 5 an hour per address, with the same response and no mail past it', async () => {
    const p = await newPerson()
    const bodies = new Set<string>()
    for (let i = 0; i < 7; i++) bodies.add((await call('POST', '/auth/request-link', { email: p.email })).text)
    expect(bodies.size).toBe(1)
    expect(mailTo(await readTestMail(), p.email)).toHaveLength(5)
  })

  it('limits 30 an hour per IP', async () => {
    const sameIp = ip()
    for (let i = 0; i < 30; i++) {
      await call('POST', '/auth/request-link', { email: addr('ghost') }, { 'x-forwarded-for': `${sameIp}, 1.1.1.1` })
    }
    const p = await newPerson()
    const res = await call('POST', '/auth/request-link', { email: p.email }, { 'x-forwarded-for': sameIp })
    expect(res.status).toBe(200)
    expect(mailTo(await readTestMail(), p.email)).toHaveLength(0)
    // Another IP is unaffected.
    await call('POST', '/auth/request-link', { email: p.email })
    expect(mailTo(await readTestMail(), p.email)).toHaveLength(1)
  })

  it('rejects a malformed address', async () => {
    expect((await call('POST', '/auth/request-link', { email: 'nope' })).status).toBe(400)
  })
})

describe('signup', () => {
  it('creates a person, mails a link, and the link confirms the email', async () => {
    const email = addr('new')
    const res = await call('POST', '/auth/signup', { name: 'Newbie', email })
    expect(res.status).toBe(200)
    const [person] = await sql`select * from people where lower(email) = ${email}`
    expect(person.name).toBe('Newbie')
    const mail = mailTo(await readTestMail(), email)
    expect(mail).toHaveLength(1)
    const ex = await call('POST', '/auth/exchange', { token: tokenIn(mail[0]) })
    expect(ex.status).toBe(200)
    const { data } = await service.auth.admin.getUserById((await personRow(person.id)).auth_user_id)
    expect(data.user?.email_confirmed_at).toBeTruthy()
  })

  it('answers the same for an existing address, keeps its name, and still sends a link', async () => {
    const p = await newPerson('Original')
    const fresh = await call('POST', '/auth/signup', { name: 'Whoever', email: addr('fresh') })
    const existing = await call('POST', '/auth/signup', { name: 'Hijack', email: p.email.toUpperCase() })
    expect(existing.status).toBe(200)
    expect(existing.text).toBe(fresh.text)
    expect((await personRow(p.id)).name).toBe('Original')
    expect(mailTo(await readTestMail(), p.email)).toHaveLength(1)
  })

  it('is rate limited per address like request-link', async () => {
    const email = addr('lim')
    for (let i = 0; i < 7; i++) await call('POST', '/auth/signup', { name: 'X', email })
    expect(mailTo(await readTestMail(), email)).toHaveLength(5)
  })

  it('requires a name and a valid email', async () => {
    expect((await call('POST', '/auth/signup', { name: ' ', email: addr() })).status).toBe(400)
    expect((await call('POST', '/auth/signup', { name: 'A', email: 'x' })).status).toBe(400)
  })
})

describe('rate limit model', () => {
  it('counts within a window and starts a new one after it', async () => {
    const key = `t:${uniq()}`
    const t0 = new Date()
    expect(await RateLimit.hit(key, 2, 60, t0)).toBe(true)
    expect(await RateLimit.hit(key, 2, 60, t0)).toBe(true)
    expect(await RateLimit.hit(key, 2, 60, t0)).toBe(false)
    expect(await RateLimit.hit(key, 2, 60, new Date(t0.getTime() + 61_000))).toBe(true)
  })
})

describe('requireViewer', () => {
  it('gives 401 without a token or with an invalid one', async () => {
    expect((await call('GET', '/account')).status).toBe(401)
    expect((await call('GET', '/account', undefined, bearer('garbage'))).status).toBe(401)
  })

  it('links a verified email to the existing person, ignoring case', async () => {
    const p = await newPerson('Mixed', 'Mixed-' + uniq() + '@Example.test')
    const { data } = await service.auth.admin.createUser({ email: p.email.toLowerCase(), password: 'pw-123456', email_confirm: true })
    const anon = anonClient()
    const { data: s } = await anon.auth.signInWithPassword({ email: p.email.toLowerCase(), password: 'pw-123456' })
    const res = await call('GET', '/account', undefined, bearer(s.session!.access_token))
    expect(res.status).toBe(200)
    expect(res.json.name).toBe('Mixed')
    expect((await personRow(p.id)).auth_user_id).toBe(data.user!.id)
  })

  it('creates a person from verified Google-style metadata on first sign-in', async () => {
    const email = addr('g')
    await service.auth.admin.createUser({
      email,
      password: 'pw-123456',
      email_confirm: true,
      user_metadata: { full_name: 'Gail Google', avatar_url: 'https://lh3.example.test/a.png' },
    })
    const anon = anonClient()
    const { data: s } = await anon.auth.signInWithPassword({ email, password: 'pw-123456' })
    const res = await call('GET', '/account', undefined, bearer(s.session!.access_token))
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ name: 'Gail Google', email, photoUrl: 'https://lh3.example.test/a.png' })
    expect(await sql`select 1 from people where lower(email) = ${email}`).toHaveLength(1)
  })

  it('never attaches an unverified email to an existing person', async () => {
    const f = await christmasFixture()
    const victim = f.people.priya
    const { data } = await service.auth.admin.createUser({ email: addr('attacker'), password: 'pw-123456', email_confirm: true })
    const anon = anonClient()
    const { data: s } = await anon.auth.signInWithPassword({ email: data.user!.email!, password: 'pw-123456' })
    // The same user as the server sees it, but claiming the victim's address, unverified.
    const real = service.auth.getUser.bind(service.auth)
    vi.spyOn(service.auth, 'getUser').mockImplementation(async (jwt?: string) => {
      const r = await real(jwt)
      return { ...r, data: { user: { ...r.data.user!, email: victim.email!.toUpperCase(), email_confirmed_at: undefined } } } as any
    })
    const res = await call('GET', '/account', undefined, bearer(s.session!.access_token))
    expect(res.status).toBe(401)
    expect((await personRow(victim.id)).auth_user_id).toBeNull()
    expect(await sql`select 1 from people where lower(email) = lower(${victim.email})`).toHaveLength(1)
  })
})

describe('sensitive link', () => {
  it('is mailed to the viewer, single-use, with the settings URL', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const res = await call('POST', '/account/sensitive-link', {}, bearer(access))
    expect(res.status).toBe(200)
    const [mail] = mailTo(await readTestMail(), p.email)
    expect(mail.text).toContain(`${env.APP_URL}/settings?sensitive=`)
    const row = (await sql`select * from login_tokens where person_id = ${p.id} and purpose = 'sensitive'`)[0]
    expect(row.expires_at.getTime() - row.created_at.getTime()).toBeLessThanOrEqual(15 * 60 * 1000 + 5000)
    const token = sensitiveIn(mail)
    const ok = await call('POST', '/account/email', { sensitiveToken: token, email: addr('same') }, bearer(access))
    expect(ok.status).toBe(200)
    const again = await call('POST', '/account/email', { sensitiveToken: token, email: addr('again') }, bearer(access))
    expect(again.status).toBe(403)
  })

  it('is rejected after 15 minutes', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const t0 = new Date()
    const token = await sensitiveToken(p.id, t0)
    setClockForTest(() => new Date(t0.getTime() + 16 * 60 * 1000))
    const res = await call('POST', '/account/password', { sensitiveToken: token, password: 'new-password-1' }, bearer(access))
    expect(res.status).toBe(403)
    setClockForTest(() => new Date(t0.getTime() + 14 * 60 * 1000))
    const ok = await call('POST', '/account/password', { sensitiveToken: token, password: 'new-password-1' }, bearer(access))
    expect(ok.status).toBe(200)
  })

  it('does not accept an email-link token, or another person\'s sensitive token', async () => {
    const p = await newPerson()
    const q = await newPerson()
    const access = await sessionFor(p.id)
    const emailLink = new URL(await linkFor(p.id, '/', new Date())).pathname.split('/').pop()!
    const theirs = await sensitiveToken(q.id)
    for (const sensitiveToken of [emailLink, theirs, 'junk']) {
      const res = await call('POST', '/account/password', { sensitiveToken, password: 'new-password-1' }, bearer(access))
      expect(res.status).toBe(403)
    }
    // A wrong-owner attempt doesn't burn the owner's token.
    const owner = await sessionFor(q.id)
    expect((await call('POST', '/account/password', { sensitiveToken: theirs, password: 'new-password-1' }, bearer(owner))).status).toBe(200)
  })

  it('succeeds only once when used concurrently', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const token = await sensitiveToken(p.id)
    const results = await Promise.all(
      [1, 2, 3].map((i) => call('POST', '/account/password', { sensitiveToken: token, password: `new-password-${i}` }, bearer(access))),
    )
    expect(results.map((r) => r.status).sort()).toEqual([200, 403, 403])
  })

  it('requires sign-in', async () => {
    expect((await call('POST', '/account/sensitive-link', {})).status).toBe(401)
  })
})

describe('change email', () => {
  it('updates people and the auth user', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const next = addr('moved')
    const res = await call('POST', '/account/email', { sensitiveToken: await sensitiveToken(p.id), email: next }, bearer(access))
    expect(res.status).toBe(200)
    const row = await personRow(p.id)
    expect(row.email).toBe(next)
    const { data } = await service.auth.admin.getUserById(row.auth_user_id)
    expect(data.user?.email).toBe(next)
    expect(data.user?.email_confirmed_at).toBeTruthy()
  })

  it('returns 409 for a taken address, ignoring case, and keeps the token usable', async () => {
    const p = await newPerson()
    const q = await newPerson('Quinn', 'Quinn-' + uniq() + '@Example.test')
    const access = await sessionFor(p.id)
    const token = await sensitiveToken(p.id)
    const res = await call('POST', '/account/email', { sensitiveToken: token, email: q.email.toLowerCase() }, bearer(access))
    expect(res.status).toBe(409)
    expect(res.json.error).toMatch(/already/i)
    expect((await personRow(p.id)).email).toBe(p.email)
    const ok = await call('POST', '/account/email', { sensitiveToken: token, email: addr('free') }, bearer(access))
    expect(ok.status).toBe(200)
  })

  it('restores the auth email when the people update fails', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const authId = (await personRow(p.id)).auth_user_id
    const next = addr('race')
    // Someone takes the address between the auth update and the people update.
    const real = service.auth.admin.updateUserById.bind(service.auth.admin)
    let raced = false
    vi.spyOn(service.auth.admin, 'updateUserById').mockImplementation(async (id, attrs) => {
      const r = await real(id, attrs)
      if (!raced && attrs.email === next) {
        raced = true
        await sql`insert into people (name, email) values ('Racer', ${next})`
      }
      return r
    })
    const token = await sensitiveToken(p.id)
    const res = await call('POST', '/account/email', { sensitiveToken: token, email: next }, bearer(access))
    expect(res.status).toBe(409)
    expect((await personRow(p.id)).email).toBe(p.email)
    const { data } = await service.auth.admin.getUserById(authId)
    expect(data.user?.email).toBe(p.email.toLowerCase())
  })
})

describe('password', () => {
  it('sets a password the person can sign in with', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const res = await call('POST', '/account/password', { sensitiveToken: await sensitiveToken(p.id), password: 'brand-new-pw' }, bearer(access))
    expect(res.status).toBe(200)
    const anon = anonClient()
    const { error } = await anon.auth.signInWithPassword({ email: p.email, password: 'brand-new-pw' })
    expect(error).toBeNull()
    // Supabase ends sessions on a password change; the route returns a fresh one.
    expect((await call('GET', '/account', undefined, bearer(access))).status).toBe(401)
    expect(res.json.access_token).toBeTruthy()
    expect((await call('GET', '/account', undefined, bearer(res.json.access_token))).json.hasPassword).toBe(true)
  })

  it('rejects a short password and does not burn the token', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const token = await sensitiveToken(p.id)
    expect((await call('POST', '/account/password', { sensitiveToken: token, password: 'short' }, bearer(access))).status).toBe(400)
    expect((await call('POST', '/account/password', { sensitiveToken: token, password: 'long-enough-pw' }, bearer(access))).status).toBe(200)
  })
})

describe('delete account', () => {
  it('anonymizes the person, removes memberships, hands over events and keeps comments', async () => {
    const f = await christmasFixture()
    const alex = f.people.alex
    const access = await sessionFor(alex.id)
    const authId = (await personRow(alex.id)).auth_user_id
    await sql`insert into reply_tokens (person_id, idea_id, token) values (${alex.id}, ${f.ideas.scarfForPriya.id}, ${'rt-' + uniq()})`
    const [earliest] = await sql`
      select person_id from event_members
      where event_id = ${f.eventId} and person_id <> ${alex.id} and participates and removed_at is null
      order by created_at, id limit 1`
    const commentsBefore = await sql`select id from comments where author_id = ${alex.id}`
    expect(commentsBefore.length).toBeGreaterThan(0)

    const res = await call('DELETE', '/account', { sensitiveToken: await sensitiveToken(alex.id) }, bearer(access))
    expect(res.status).toBe(200)

    const row = await personRow(alex.id)
    expect(row).toMatchObject({ name: 'Former member', email: null, photo_path: null, auth_user_id: null, all_email_off: true })
    expect((await sql`select creator_id from events where id = ${f.eventId}`)[0].creator_id).toBe(earliest.person_id)
    expect(await sql`select 1 from event_members where person_id = ${alex.id} and removed_at is null`).toHaveLength(0)
    expect(await sql`select 1 from reply_tokens where person_id = ${alex.id} and revoked_at is null`).toHaveLength(0)
    expect(await sql`select 1 from comments where author_id = ${alex.id}`).toHaveLength(commentsBefore.length)
    expect((await service.auth.admin.getUserById(authId)).data.user).toBeNull()
    expect((await call('GET', '/account', undefined, bearer(access))).status).toBe(401)
  })

  it('needs a sensitive token', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    expect((await call('DELETE', '/account', {}, bearer(access))).status).toBe(403)
    expect((await personRow(p.id)).email).toBe(p.email)
  })
})

describe('account details', () => {
  it('returns the profile and no gift data', async () => {
    const f = await christmasFixture()
    const access = await sessionFor(f.people.priya.id)
    const res = await call('GET', '/account', undefined, bearer(access))
    expect(res.status).toBe(200)
    expect(Object.keys(res.json).sort()).toEqual(
      ['email', 'emailPreferences', 'eventPhotoPromptedAt', 'googleConnected', 'hasPassword', 'name', 'photoPromptedAt', 'photoUrl'],
    )
    expect(res.json).toMatchObject({
      name: 'Priya', hasPassword: false, googleConnected: false, photoUrl: null,
      photoPromptedAt: null, eventPhotoPromptedAt: null, emailPreferences: { allEmailOff: false },
    })
  })

  it('updates name and email preferences, stamping prompted times with server time', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const before = Date.now()
    const res = await call('PATCH', '/account', { name: ' New Name ', allEmailOff: true, photoPromptedAt: true, eventPhotoPromptedAt: true }, bearer(access))
    expect(res.status).toBe(200)
    const row = await personRow(p.id)
    expect(row.name).toBe('New Name')
    expect(row.all_email_off).toBe(true)
    expect(row.photo_prompted_at.getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(row.event_photo_prompted_at).toBeTruthy()
    expect((await call('PATCH', '/account', { photoPromptedAt: '2020-01-01T00:00:00Z' }, bearer(access))).status).toBe(400)
    expect((await call('PATCH', '/account', { name: '' }, bearer(access))).status).toBe(400)
  })

  it('issues a signed upload URL, and accepts only an uploaded path', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const up = await call('POST', '/account/photo', { contentType: 'image/png' }, bearer(access))
    expect(up.status).toBe(200)
    expect(up.json.uploadUrl).toContain('/storage/v1/object/upload/sign/avatars/')
    expect(up.json.path).toMatch(/^[0-9a-f-]{36}\.png$/)
    // Not uploaded yet.
    expect((await call('PATCH', '/account', { photoPath: up.json.path }, bearer(access))).status).toBe(400)
    const put = await service.storage.from('avatars').uploadToSignedUrl(up.json.path, up.json.token, new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    expect(put.error).toBeNull()
    expect((await call('PATCH', '/account', { photoPath: up.json.path }, bearer(access))).status).toBe(200)
    const got = await call('GET', '/account', undefined, bearer(access))
    expect(got.json.photoUrl).toBe(`${env.SUPABASE_URL}/storage/v1/object/public/avatars/${up.json.path}`)
    // Arbitrary paths and URLs are refused.
    expect((await call('PATCH', '/account', { photoPath: '../../x' }, bearer(access))).status).toBe(400)
    expect((await call('PATCH', '/account', { photoPath: 'https://evil.test/a.png' }, bearer(access))).status).toBe(400)
  })
})

describe('ensureAuthUser', () => {
  it('creates and links an auth user for a person without one', async () => {
    const p = await newPerson()
    const person = (await Person.get(p.id))!
    const authId = await ensureAuthUser(person)
    expect((await personRow(p.id)).auth_user_id).toBe(authId)
    expect(await ensureAuthUser((await Person.get(p.id))!)).toBe(authId)
  })
})
