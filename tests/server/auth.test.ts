import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { AuthApiError, AuthRetryableFetchError, AuthSessionMissingError, AuthUnknownError } from '@supabase/supabase-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { setClockForTest } from '../../server/clock.js'
import { sql } from '../../server/db.js'
import { env } from '../../server/env.js'
import { clearTestMail, readTestMail, setMailerForTest, type SentMail } from '../../server/email/mailer.js'
import { linkFor } from '../../server/auth/links.js'
import { hashPassword, verifyPassword } from '../../server/auth/password.js'
import { ensureAuthUser, issueSession, profileOf } from '../../server/auth/session.js'
import { LoginToken } from '../../server/models/login-token.js'
import { Person } from '../../server/models/person.js'
import { RateLimit } from '../../server/models/rate-limit.js'
import { anonClient, service } from '../../server/supabase.js'
import { tokenFor } from './helpers/auth.js'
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
  // Sign-in mail goes out after the response; wait for it before the test looks.
  await backgroundSettled()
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
  const link = await linkFor((await Person.get(personId))!, '/', now)
  const token = new URL(link).pathname.split('/').pop()!
  const res = await call('POST', '/auth/exchange', { token })
  expect(res.status).toBe(200)
  return res.json.access_token as string
}

const mailTo = (mail: SentMail[], to: string) => mail.filter((m) => m.to === to)
const tokenIn = (m: SentMail) => /\/l\/([\w-]+)/.exec(m.text)![1]
const sensitiveIn = (m: SentMail) => /sensitive=([\w-]+)/.exec(m.text)![1]

async function sensitiveToken(personId: string, now = new Date()) {
  const { email } = (await Person.get(personId))!
  return LoginToken.create({ personId, purpose: 'sensitive', next: '/', now, sentTo: email! })
}

beforeEach(async () => {
  setClockForTest()
  setMailerForTest(null)
  await clearTestMail()
})
afterEach(() => {
  vi.restoreAllMocks()
  setClockForTest()
  setMailerForTest(null)
})

// A session for an existing, confirmed auth user by the one-time-link route, as Google would give.
async function otpSession(email: string): Promise<string> {
  const link = await service.auth.admin.generateLink({ type: 'magiclink', email })
  const { data } = await anonClient().auth.verifyOtp({ token_hash: link.data.properties!.hashed_token, type: 'email' })
  return data.session!.access_token
}

describe('email links', () => {
  it('works on day 29 and repeatedly, but exchange returns 410 on day 31', async () => {
    const p = await newPerson()
    const t0 = new Date()
    const link = await linkFor(p, '/events/1', t0)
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

  it('keeps a next that dot segments would turn into another site, as "/"', async () => {
    const p = await newPerson()
    for (const bad of ['/.//evil.com', '/a/..//evil.com', '/./\\evil.com', '/\\evil.com', '//evil.com']) {
      const link = await linkFor(p, bad, new Date())
      expect(new URL(link).searchParams.get('next'), bad).toBe('/')
    }
    const ok = await linkFor(p, '/events/a/../b?x=1', new Date())
    expect(new URL(ok).searchParams.get('next')).toBe('/events/a/../b?x=1')
  })

  it('lets a viewer signed in as the link owner pass an expired link without a new session', async () => {
    const p = await newPerson()
    const other = await newPerson('Other')
    const t0 = new Date()
    const token = new URL(await linkFor(p, '/events/3', t0)).pathname.split('/').pop()!
    const mine = await sessionFor(p.id)
    setClockForTest(() => new Date(t0.getTime() + 40 * DAY))
    const same = await call('POST', '/auth/exchange', { token }, bearer(mine))
    expect(same.status).toBe(200)
    expect(same.json).toEqual({ next: '/events/3', sameUser: true })
    // Anyone else, or no one, still gets the expired answer.
    const theirs = await sessionFor(other.id, new Date(t0.getTime() + 40 * DAY))
    const notOwner = await call('POST', '/auth/exchange', { token }, bearer(theirs))
    expect(notOwner.status).toBe(410)
    expect((await call('POST', '/auth/exchange', { token })).status).toBe(410)
    expect((await call('POST', '/auth/exchange', { token }, bearer('garbage'))).status).toBe(410)
  })

  it('gives a signed-in owner of a current link no new session either', async () => {
    const p = await newPerson()
    const token = new URL(await linkFor(p, '/', new Date())).pathname.split('/').pop()!
    const res = await call('POST', '/auth/exchange', { token }, bearer(await sessionFor(p.id)))
    expect(res.json).toEqual({ next: '/', sameUser: true })
  })

  it('stores only a hash of the token', async () => {
    const p = await newPerson()
    const link = await linkFor(p, '/', new Date())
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
    const token = new URL(await linkFor(p, '/events/9', t0)).pathname.split('/').pop()!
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
    const token = new URL(await linkFor(p, '/', new Date())).pathname.split('/').pop()!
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
    const token = new URL(await linkFor(p, '/', new Date())).pathname.split('/').pop()!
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
    // 30 earlier requests from this IP (each takes the 400 ms floor, so count them directly).
    for (let i = 0; i < 30; i++) await RateLimit.hit(`request-link:ip:${sameIp}`, 30, 3600, new Date())
    const p = await newPerson()
    const res = await call('POST', '/auth/request-link', { email: p.email }, { 'x-forwarded-for': `${sameIp}, 1.1.1.1` })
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
  it('takes only an address, creates a person with no name yet, and mails a sign-up link to the welcome page', async () => {
    const email = addr('new')
    const res = await call('POST', '/auth/signup', { email })
    expect(res.status).toBe(200)
    expect(res.json.message).toBe("We've sent you a link. Open it to finish creating your account.")
    const [person] = await sql`select * from people where lower(email) = ${email}`
    expect(person.name).toBe('')
    const mail = mailTo(await readTestMail(), email)
    expect(mail).toHaveLength(1)
    expect(mail[0].subject).toBe('Confirm your email for Under Wraps')
    expect(mail[0].text).not.toMatch(/sign-in link/i)
    expect(mail[0].text).toContain('next=%2Fwelcome')
    const ex = await call('POST', '/auth/exchange', { token: tokenIn(mail[0]) })
    expect(ex.status).toBe(200)
    expect(ex.json.next).toBe('/welcome')
    const { data } = await service.auth.admin.getUserById((await personRow(person.id)).auth_user_id)
    expect(data.user?.email_confirmed_at).toBeTruthy()
  })

  it('gives the first exchange of a sign-up link a token that can set a password, once', async () => {
    const email = addr('pw')
    await call('POST', '/auth/signup', { email })
    const [mail] = mailTo(await readTestMail(), email)
    const ex = await call('POST', '/auth/exchange', { token: tokenIn(mail) })
    expect(typeof ex.json.sensitiveToken).toBe('string')
    const set = await call(
      'POST',
      '/account/password',
      { sensitiveToken: ex.json.sensitiveToken, password: 'chosen-at-welcome' },
      bearer(ex.json.access_token),
    )
    expect(set.status).toBe(200)
    expect((await call('POST', '/auth/password', { email, password: 'chosen-at-welcome' })).status).toBe(200)
    // The link still signs in, but no longer comes with a password token.
    const again = await call('POST', '/auth/exchange', { token: tokenIn(mail) })
    expect(again.status).toBe(200)
    expect(again.json.sensitiveToken).toBeUndefined()
  })

  it('gives no password token for a sign-in link, even on a first sign-in', async () => {
    const p = await newPerson('Invited Ivy')
    const link = await linkFor((await Person.get(p.id))!, '/', new Date())
    const ex = await call('POST', '/auth/exchange', { token: new URL(link).pathname.split('/').pop()! })
    expect(ex.status).toBe(200)
    expect(ex.json.sensitiveToken).toBeUndefined()
  })

  it('answers the same for an address that has an account, and mails it a sign-in link that says so', async () => {
    const p = await newPerson('Original')
    await sessionFor(p.id)
    await clearTestMail()
    const fresh = await call('POST', '/auth/signup', { email: addr('fresh') })
    const existing = await call('POST', '/auth/signup', { email: p.email.toUpperCase() })
    expect(existing.status).toBe(200)
    expect(existing.text).toBe(fresh.text)
    expect((await personRow(p.id)).name).toBe('Original')
    const mail = mailTo(await readTestMail(), p.email)
    expect(mail).toHaveLength(1)
    expect(mail[0].subject).toBe('You already have an Under Wraps account')
    expect(mail[0].text).toContain('next=%2F')
    expect(mail[0].text).not.toContain('welcome')
  })

  it('sends an invited person who has never signed in a sign-up link, keeping the name they were given', async () => {
    const p = await newPerson('Invited Ida')
    await call('POST', '/auth/signup', { email: p.email })
    const [mail] = mailTo(await readTestMail(), p.email)
    expect(mail.subject).toBe('Confirm your email for Under Wraps')
    expect((await personRow(p.id)).name).toBe('Invited Ida')
  })

  it('ignores a name sent with it', async () => {
    const email = addr('named')
    await call('POST', '/auth/signup', { name: 'Typed', email })
    expect((await sql`select name from people where lower(email) = ${email}`)[0].name).toBe('')
  })

  it('is rate limited per address like request-link', async () => {
    const email = addr('lim')
    for (let i = 0; i < 7; i++) await call('POST', '/auth/signup', { email })
    expect(mailTo(await readTestMail(), email)).toHaveLength(5)
  })

  it('requires a valid email', async () => {
    expect((await call('POST', '/auth/signup', { email: 'x' })).status).toBe(400)
  })

  it('sends an expired sign-up link again as a sign-up link', async () => {
    const email = addr('late')
    await call('POST', '/auth/signup', { email })
    const [first] = mailTo(await readTestMail(), email)
    await clearTestMail()
    expect((await call('POST', '/auth/resend', { token: tokenIn(first) })).status).toBe(200)
    const [again] = mailTo(await readTestMail(), email)
    expect(again.subject).toBe('Confirm your email for Under Wraps')
    expect(again.text).toContain('next=%2Fwelcome')
  })
})

describe('sign-in code', () => {
  const MIN = 60 * 1000
  const codeIn = (m: SentMail) => /code[^\d]*(\d{6})\b/i.exec(m.text)![1]
  async function mailedCode(email: string) {
    await call('POST', '/auth/request-link', { email, next: '/events/7' })
    const mail = mailTo(await readTestMail(), email)
    return codeIn(mail[mail.length - 1])
  }

  it('from a sign-up mail, gives a token that can set a password; from a sign-in mail, none', async () => {
    const email = addr('code-pw')
    await call('POST', '/auth/signup', { email })
    const [signUp] = mailTo(await readTestMail(), email)
    const res = await call('POST', '/auth/code', { email, code: codeIn(signUp) })
    expect(res.status).toBe(200)
    expect(res.json.next).toBe('/welcome')
    const set = await call('POST', '/account/password', { sensitiveToken: res.json.sensitiveToken, password: 'chosen-at-welcome' }, bearer(res.json.access_token))
    expect(set.status).toBe(200)

    const p = await newPerson('Invited Ines')
    const signIn = await call('POST', '/auth/code', { email: p.email, code: await mailedCode(p.email) })
    expect(signIn.status).toBe(200)
    expect(signIn.json.sensitiveToken).toBeUndefined()
  })

  it('comes in the sign-in mail with the link, and signs in once at /auth/code, ignoring case and spaces', async () => {
    const p = await newPerson()
    const code = await mailedCode(p.email)
    expect(code).toMatch(/^\d{6}$/)
    const typed = `${code.slice(0, 3)} ${code.slice(3)}`
    const res = await call('POST', '/auth/code', { email: p.email.toUpperCase(), code: typed })
    expect(res.status).toBe(200)
    expect(res.json.next).toBe('/events/7')
    expect((await call('GET', '/account', undefined, bearer(res.json.access_token))).status).toBe(200)
    // It works once.
    expect((await call('POST', '/auth/code', { email: p.email, code })).status).toBe(400)
  })

  it('expires after 15 minutes', async () => {
    const p = await newPerson()
    const t0 = new Date()
    setClockForTest(() => t0)
    const code = await mailedCode(p.email)
    setClockForTest(() => new Date(t0.getTime() + 16 * MIN))
    expect((await call('POST', '/auth/code', { email: p.email, code })).status).toBe(400)
  })

  it('answers a wrong code, an unknown address and a malformed code the same way', async () => {
    const p = await newPerson()
    const code = await mailedCode(p.email)
    const wrong = await call('POST', '/auth/code', { email: p.email, code: code === '000000' ? '111111' : '000000' })
    const unknown = await call('POST', '/auth/code', { email: addr('ghost'), code })
    const malformed = await call('POST', '/auth/code', { email: p.email, code: 'abc' })
    expect(wrong.status).toBe(400)
    expect(unknown.text).toBe(wrong.text)
    expect(malformed.text).toBe(wrong.text)
    // The right code still works after a wrong guess.
    expect((await call('POST', '/auth/code', { email: p.email, code })).status).toBe(200)
  })

  it('accepts only the newest code', async () => {
    const p = await newPerson()
    const first = await mailedCode(p.email)
    const second = await mailedCode(p.email)
    if (first !== second) expect((await call('POST', '/auth/code', { email: p.email, code: first })).status).toBe(400)
    expect((await call('POST', '/auth/code', { email: p.email, code: second })).status).toBe(200)
  })

  it('stores only a hash of the code', async () => {
    const p = await newPerson()
    const code = await mailedCode(p.email)
    const rows = await sql`select * from login_tokens where person_id = ${p.id} and purpose = 'email_code'`
    expect(rows).toHaveLength(1)
    expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(rows[0])).not.toContain(code)
  })

  it('stops working when the address changes', async () => {
    const p = await newPerson()
    const code = await mailedCode(p.email)
    await sql`update people set email = ${addr('moved')} where id = ${p.id}`
    expect((await call('POST', '/auth/code', { email: p.email, code })).status).toBe(400)
  })

  it('limits tries to 5 an hour and 10 a day per address, even with the right code', async () => {
    const p = await newPerson()
    const t0 = new Date()
    setClockForTest(() => t0)
    const code = await mailedCode(p.email)
    const wrong = code === '000000' ? '111111' : '000000'
    for (let i = 0; i < 5; i++) expect((await call('POST', '/auth/code', { email: p.email, code: wrong })).status).toBe(400)
    expect((await call('POST', '/auth/code', { email: p.email, code })).status).toBe(429)

    setClockForTest(() => new Date(t0.getTime() + 61 * MIN))
    const later = await mailedCode(p.email)
    const wrongLater = later === '000000' ? '111111' : '000000'
    // The 6th try above counted, so 4 more fill the day.
    for (let i = 0; i < 4; i++) expect((await call('POST', '/auth/code', { email: p.email, code: wrongLater })).status).toBe(400)
    expect((await call('POST', '/auth/code', { email: p.email, code: later })).status).toBe(429)
  })

  it('comes in the sign-up mail too, landing on the welcome page with the address confirmed', async () => {
    const email = addr('new')
    await call('POST', '/auth/signup', { email })
    const [mail] = mailTo(await readTestMail(), email)
    const res = await call('POST', '/auth/code', { email, code: codeIn(mail) })
    expect(res.status).toBe(200)
    expect(res.json.next).toBe('/welcome')
    const [person] = await sql`select auth_user_id from people where lower(email) = ${email}`
    const { data } = await service.auth.admin.getUserById(person.auth_user_id)
    expect(data.user?.email_confirmed_at).toBeTruthy()
  })
})

describe('a person who has not given a name yet', () => {
  async function nameless() {
    const email = addr('nameless')
    await call('POST', '/auth/signup', { email })
    const [mail] = mailTo(await readTestMail(), email)
    const ex = await call('POST', '/auth/exchange', { token: tokenIn(mail) })
    const [row] = await sql`select id from people where lower(email) = ${email}`
    return { id: row.id as string, email, access: ex.json.access_token as string }
  }

  it('can use the account routes, and nothing else until they give a name', async () => {
    const p = await nameless()
    const account = await call('GET', '/account', undefined, bearer(p.access))
    expect(account.status).toBe(200)
    expect(account.json.name).toBe('')
    const refused = await call('GET', '/events', undefined, bearer(p.access))
    expect(refused.status).toBe(403)
    expect(refused.json).toEqual({ error: 'Add your name first.', needsName: true })
    expect((await call('POST', '/account/photo', { contentType: 'image/png' }, bearer(p.access))).status).toBe(200)
    expect((await call('PATCH', '/account', { name: 'Nora', photoPromptedAt: true }, bearer(p.access))).status).toBe(200)
    expect((await call('GET', '/events', undefined, bearer(p.access))).status).toBe(200)
  })

  it('takes the name an inviter enters, while they still have none', async () => {
    const p = await nameless()
    expect((await Person.ensure({ name: 'From Invite', email: p.email.toUpperCase() })).name).toBe('From Invite')
    expect((await Person.ensure({ name: 'Second Invite', email: p.email })).name).toBe('From Invite')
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

  it('answers 500, not 401, when Auth itself fails, so an outage does not sign anyone out', async () => {
    const token = await tokenFor((await christmasFixture()).people.alex)
    const fail = (error: unknown) =>
      vi.spyOn(service.auth, 'getClaims').mockResolvedValue({ data: null, error } as never)
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    fail(new AuthRetryableFetchError('fetch failed', 0))
    expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(500)
    fail(new AuthApiError('upstream down', 503, 'unexpected_failure'))
    expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(500)
    fail(new AuthUnknownError('???', new Error('x')))
    expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(500)
    vi.spyOn(service.auth, 'getClaims').mockRejectedValue(new Error('socket hang up'))
    expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(500)
    // Auth saying the token is bad still means 401.
    fail(new AuthApiError('invalid JWT', 403, 'bad_jwt'))
    expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(401)
    fail(new AuthApiError('expired', 401, 'bad_jwt'))
    expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(401)
    fail(new AuthSessionMissingError())
    expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(401)
    // Being rate limited or timed out by Auth says nothing about the token.
    for (const [status, code] of [[429, 'over_request_rate_limit'], [408, 'request_timeout'], [400, 'validation_failed'], [404, 'not_found']] as const) {
      fail(new AuthApiError('not about the token', status, code))
      expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(500)
    }
    quiet.mockRestore()
  })

  it('checks the token without asking Auth, once the person is linked', async () => {
    const token = await tokenFor((await christmasFixture()).people.alex)
    const asked = vi.spyOn(service.auth, 'getUser')
    expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(200)
    expect(asked).not.toHaveBeenCalled()
  })

  it('refuses a token as soon as its session is signed out, though it has not expired', async () => {
    const token = await tokenFor((await christmasFixture()).people.alex)
    expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(200)
    const { error } = await service.auth.admin.signOut(token, 'global')
    expect(error).toBeNull()
    expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(401)
  })

  it('refuses a token once its login is deleted or banned', async () => {
    const f = await christmasFixture()
    const banned = await tokenFor(f.people.alex)
    const deleted = await tokenFor(f.people.sam)
    await service.auth.admin.updateUserById((await personRow(f.people.alex.id)).auth_user_id, { ban_duration: '24h' })
    await service.auth.admin.deleteUser((await personRow(f.people.sam.id)).auth_user_id)
    expect((await call('GET', '/account', undefined, bearer(banned))).status).toBe(401)
    expect((await call('GET', '/account', undefined, bearer(deleted))).status).toBe(401)
  })

  it('refuses a token whose signature, claims or algorithm were tampered with', async () => {
    const token = await tokenFor((await christmasFixture()).people.alex)
    const [header, payload, signature] = token.split('.')
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const read = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    const other = await tokenFor((await christmasFixture()).people.sam)
    const flipped = signature.slice(0, -2) + (signature.endsWith('AA') ? 'BB' : 'AA')
    const forged = [
      `${header}.${payload}.${flipped}`,
      // Someone else's claims under this token's signature.
      `${header}.${other.split('.')[1]}.${signature}`,
      `${b64({ ...read(header), alg: 'none' })}.${payload}.`,
      `${b64({ ...read(header), alg: 'RS256' })}.${payload}.${signature}`,
      `${b64({ ...read(header), alg: 'HS256' })}.${payload}.${signature}`,
      `${header}.${b64({ ...read(payload), session_id: 'not-a-uuid' })}.${signature}`,
    ]
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const t of forged) expect((await call('GET', '/account', undefined, bearer(t))).status, t).toBe(401)
    quiet.mockRestore()
  })

  it('links a verified email to the existing person, ignoring case', async () => {
    const p = await newPerson('Mixed', 'Mixed-' + uniq() + '@Example.test')
    const { data } = await service.auth.admin.createUser({ email: p.email.toLowerCase(), email_confirm: true })
    const res = await call('GET', '/account', undefined, bearer(await otpSession(p.email.toLowerCase())))
    expect(res.status).toBe(200)
    expect(res.json.name).toBe('Mixed')
    expect((await personRow(p.id)).auth_user_id).toBe(data.user!.id)
  })

  it('creates a person on first sign-in with a verified email, capping the name and ignoring user-set photos', async () => {
    const email = addr('g')
    await service.auth.admin.createUser({
      email,
      email_confirm: true,
      user_metadata: { full_name: 'G'.repeat(300), avatar_url: 'https://tracker.example.test/a.png' },
    })
    const res = await call('GET', '/account', undefined, bearer(await otpSession(email)))
    expect(res.status).toBe(200)
    expect(res.json.name).toHaveLength(100)
    expect(res.json.photoUrl).toBeNull()
    expect(await sql`select 1 from people where lower(email) = ${email}`).toHaveLength(1)
    // No photo came with the login, so nothing is chosen yet and others may add one.
    expect((await sql`select photo_chosen_at from people where lower(email) = ${email}`)[0].photo_chosen_at).toBeNull()
  })

  it('creates a person with the Google photo already chosen, so others cannot replace it', async () => {
    const email = addr('goog')
    await service.auth.admin.createUser({ email, email_confirm: true })
    const token = await otpSession(email)
    const real = service.auth.getUser.bind(service.auth)
    vi.spyOn(service.auth, 'getUser').mockImplementation(async (jwt?: string) => {
      const r = await real(jwt)
      const identities = [{ provider: 'google', identity_data: { full_name: 'Gail', avatar_url: 'https://lh3.test/g.png' } }]
      return { ...r, data: { user: { ...r.data.user!, identities } } } as any
    })
    expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(200)
    const row = (await sql`select photo_path, photo_chosen_at from people where lower(email) = ${email}`)[0]
    expect(row.photo_path).toBe('https://lh3.test/g.png')
    expect(row.photo_chosen_at).not.toBeNull()
  })

  it('takes the photo only from a Google identity', () => {
    const user = (identities: unknown) =>
      ({ email: 'a@example.test', user_metadata: { name: 'Meta', avatar_url: 'https://x.test/meta.png' }, identities }) as never
    expect(profileOf(user([]))).toEqual({ name: 'Meta', photo: null })
    expect(
      profileOf(user([{ provider: 'google', identity_data: { full_name: 'Gail', avatar_url: 'https://lh3.test/g.png' } }])),
    ).toEqual({ name: 'Gail', photo: 'https://lh3.test/g.png' })
    expect(profileOf(user([{ provider: 'google', identity_data: { picture: 'http://insecure.test/g.png' } }])).photo).toBeNull()
  })

  it('never attaches an unverified email to an existing person', async () => {
    const f = await christmasFixture()
    const victim = f.people.priya
    const { data } = await service.auth.admin.createUser({ email: addr('attacker'), email_confirm: true })
    const token = await otpSession(data.user!.email!)
    // The same user as the server sees it, but claiming the victim's address, unverified.
    const real = service.auth.getUser.bind(service.auth)
    vi.spyOn(service.auth, 'getUser').mockImplementation(async (jwt?: string) => {
      const r = await real(jwt)
      return { ...r, data: { user: { ...r.data.user!, email: victim.email!.toUpperCase(), email_confirmed_at: undefined } } } as any
    })
    const res = await call('GET', '/account', undefined, bearer(token))
    expect(res.status).toBe(401)
    expect((await personRow(victim.id)).auth_user_id).toBeNull()
  })

  it('cannot be taken over by a browser password signup at an invited address (real client)', async () => {
    const invited = await newPerson('Invited')
    const password = 'attacker-chosen-pw'
    const signUp = await anonClient().auth.signUp({ email: invited.email, password })
    // Signups are off, so there is no session; and whatever came back must not open the account.
    expect(signUp.data.session).toBeNull()
    for (const session of [signUp.data.session]) {
      if (session) expect((await call('GET', '/account', undefined, bearer(session.access_token))).status).toBe(401)
    }
    const signIn = await anonClient().auth.signInWithPassword({ email: invited.email, password })
    expect(signIn.data.session).toBeNull()
    expect((await personRow(invited.id)).auth_user_id).toBeNull()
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
    const emailLink = new URL(await linkFor(p, '/', new Date())).pathname.split('/').pop()!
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
  async function requestChange(p: { id: string }, access: string, email: string, token?: string) {
    return call('POST', '/account/email', { sensitiveToken: token ?? (await sensitiveToken(p.id)), email }, bearer(access))
  }
  const confirmToken = (mail: SentMail[], to: string) => /confirmEmail=([\w-]+)/.exec(mailTo(mail, to)[0].text)![1]

  it('changes nothing until the new address confirms, then updates people and the auth user', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const next = addr('moved')
    const res = await requestChange(p, access, next)
    expect(res.status).toBe(200)
    expect(res.json.pending).toBe(true)
    expect((await personRow(p.id)).email).toBe(p.email)
    const mail = await readTestMail()
    expect(mailTo(mail, p.email).filter((m) => m.text.includes('confirmEmail'))).toHaveLength(0)
    expect(mailTo(mail, next)[0].text).toContain(`${env.APP_URL}/settings?confirmEmail=`)

    const token = confirmToken(mail, next)
    const done = await call('POST', '/account/email/confirm', { token }, bearer(access))
    expect(done.status).toBe(200)
    const row = await personRow(p.id)
    expect(row.email).toBe(next)
    const { data } = await service.auth.admin.getUserById(row.auth_user_id)
    expect(data.user?.email).toBe(next)
    // Single use.
    expect((await call('POST', '/account/email/confirm', { token }, bearer(access))).status).toBe(403)
  })

  it('needs the signed-in owner: no session gets 401, someone else gets 404, and the token stays usable', async () => {
    const p = await newPerson()
    const other = await newPerson()
    const access = await sessionFor(p.id)
    const next = addr('owner')
    await requestChange(p, access, next)
    const token = confirmToken(await readTestMail(), next)
    expect((await call('POST', '/account/email/confirm', { token })).status).toBe(401)
    const stranger = await call('POST', '/account/email/confirm', { token }, bearer(await sessionFor(other.id)))
    const unknownRoute = await call('GET', '/no-such-route')
    expect(stranger.status).toBe(404)
    expect(stranger.text).toBe(unknownRoute.text)
    expect((await personRow(p.id)).email).toBe(p.email)
    expect((await call('POST', '/account/email/confirm', { token }, bearer(access))).status).toBe(200)
    expect((await personRow(p.id)).email).toBe(next)
  })

  it('does not accept other kinds of token at confirm, or a confirm token elsewhere', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const emailLink = new URL(await linkFor(p, '/', new Date())).pathname.split('/').pop()!
    expect((await call('POST', '/account/email/confirm', { token: emailLink }, bearer(access))).status).toBe(403)
    expect((await call('POST', '/account/email/confirm', { token: await sensitiveToken(p.id) }, bearer(access))).status).toBe(403)
    const next = addr('x')
    await requestChange(p, access, next)
    const t = confirmToken(await readTestMail(), next)
    expect((await call('POST', '/auth/exchange', { token: t })).status).toBe(404)
    expect((await call('POST', '/account/password', { sensitiveToken: t, password: 'long-enough-pw' }, bearer(access))).status).toBe(403)
  })

  it('expires the confirmation after 15 minutes', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const next = addr('slow')
    const t0 = new Date()
    setClockForTest(() => t0)
    await requestChange(p, access, next)
    const token = confirmToken(await readTestMail(), next)
    setClockForTest(() => new Date(t0.getTime() + 16 * 60_000))
    expect((await call('POST', '/account/email/confirm', { token }, bearer(access))).status).toBe(403)
    expect((await personRow(p.id)).email).toBe(p.email)
  })

  it('returns 409 for a taken address at request time, ignoring case, and keeps the token usable', async () => {
    const p = await newPerson()
    const q = await newPerson('Quinn', 'Quinn-' + uniq() + '@Example.test')
    const access = await sessionFor(p.id)
    const token = await sensitiveToken(p.id)
    const res = await requestChange(p, access, q.email.toLowerCase(), token)
    expect(res.status).toBe(409)
    expect(res.json.error).toMatch(/already/i)
    expect((await requestChange(p, access, addr('free'), token)).status).toBe(200)
  })

  it('returns 409 at confirm when the address was taken meanwhile', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const next = addr('contested')
    await requestChange(p, access, next)
    const token = confirmToken(await readTestMail(), next)
    await newPerson('Taker', next.toUpperCase())
    const res = await call('POST', '/account/email/confirm', { token }, bearer(access))
    expect(res.status).toBe(409)
    expect((await personRow(p.id)).email).toBe(p.email)
  })

  it('restores the auth email when the people update fails', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const authId = (await personRow(p.id)).auth_user_id
    const next = addr('race')
    await requestChange(p, access, next)
    const token = confirmToken(await readTestMail(), next)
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
    const res = await call('POST', '/account/email/confirm', { token }, bearer(access))
    expect(res.status).toBe(409)
    expect((await personRow(p.id)).email).toBe(p.email)
    const { data } = await service.auth.admin.getUserById(authId)
    expect(data.user?.email).toBe(p.email.toLowerCase())
  })

  it('answers 500, not 409, when Supabase Auth fails for another reason', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const next = addr('outage')
    await requestChange(p, access, next)
    const token = confirmToken(await readTestMail(), next)
    vi.spyOn(service.auth.admin, 'updateUserById').mockResolvedValue({ data: { user: null }, error: { message: 'down', status: 500, code: 'unexpected_failure' } } as never)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await call('POST', '/account/email/confirm', { token }, bearer(access))).status).toBe(500)
    expect(errors).toHaveBeenCalled()
    expect((await personRow(p.id)).email).toBe(p.email)
  })

  it('ends old email links and unused sensitive links when the email changes', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const oldLink = new URL(await linkFor(p, '/', new Date())).pathname.split('/').pop()!
    const preChange = await sensitiveToken(p.id)
    const next = addr('fresh')
    await requestChange(p, access, next)
    expect((await call('POST', '/account/email/confirm', { token: confirmToken(await readTestMail(), next) }, bearer(access))).status).toBe(200)
    expect((await call('POST', '/auth/exchange', { token: oldLink })).status).toBe(410)
    const res = await call('POST', '/account/password', { sensitiveToken: preChange, password: 'long-enough-pw' }, bearer(access))
    expect(res.status).toBe(403)
  })
})

describe('password', () => {
  it('is stored as a hash in people, and signs in through /auth/password', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const res = await call('POST', '/account/password', { sensitiveToken: await sensitiveToken(p.id), password: 'brand-new-pw' }, bearer(access))
    expect(res.status).toBe(200)
    const row = await personRow(p.id)
    expect(row.password_hash).toMatch(/^scrypt\$/)
    expect(row.password_hash).not.toContain('brand-new-pw')
    // Supabase never learns the password.
    const viaSupabase = await anonClient().auth.signInWithPassword({ email: p.email, password: 'brand-new-pw' })
    expect(viaSupabase.data.session).toBeNull()
    // The old session ended; the response carries a fresh one.
    expect((await call('GET', '/account', undefined, bearer(access))).status).toBe(401)
    const fresh = await call('GET', '/account', undefined, bearer(res.json.access_token))
    expect(fresh.status).toBe(200)
    expect(fresh.json.hasPassword).toBe(true)

    const login = await call('POST', '/auth/password', { email: p.email.toUpperCase(), password: 'brand-new-pw' })
    expect(login.status).toBe(200)
    expect((await call('GET', '/account', undefined, bearer(login.json.access_token))).status).toBe(200)
  })

  it('gives an identical 401 for a wrong password and an unknown address', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    await call('POST', '/account/password', { sensitiveToken: await sensitiveToken(p.id), password: 'brand-new-pw' }, bearer(access))
    const wrong = await call('POST', '/auth/password', { email: p.email, password: 'nope-nope-nope' })
    const unknown = await call('POST', '/auth/password', { email: addr('ghost'), password: 'nope-nope-nope' })
    const noPassword = await call('POST', '/auth/password', { email: (await newPerson()).email, password: 'nope-nope-nope' })
    expect(wrong.status).toBe(401)
    expect(unknown.status).toBe(401)
    expect(unknown.text).toBe(wrong.text)
    expect(noPassword.text).toBe(wrong.text)
  })

  it('limits attempts to 10 per address and 50 per IP per 15 minutes, existing address or not', async () => {
    const p = await newPerson()
    for (const email of [p.email, addr('ghost')]) {
      const statuses: number[] = []
      for (let i = 0; i < 12; i++) statuses.push((await call('POST', '/auth/password', { email, password: 'wrong-pw-1' })).status)
      expect(statuses.slice(0, 10).every((x) => x === 401)).toBe(true)
      expect(statuses.slice(10)).toEqual([429, 429])
    }
    const sameIp = ip()
    const results: number[] = []
    for (let i = 0; i < 52; i++) {
      results.push((await call('POST', '/auth/password', { email: addr('g'), password: 'wrong-pw-1' }, { 'x-forwarded-for': sameIp })).status)
    }
    expect(results.slice(50)).toEqual([429, 429])
  })

  it('cannot be used to set a password at Supabase that signs anyone in (real client)', async () => {
    const p = await newPerson()
    const token = new URL(await linkFor(p, '/', new Date())).pathname.split('/').pop()!
    // The attacker exchanges a forwarded link, then sets a password straight at Supabase.
    const ex = await call('POST', '/auth/exchange', { token })
    const attacker = anonClient()
    await attacker.auth.setSession({ access_token: ex.json.access_token, refresh_token: ex.json.refresh_token })
    await attacker.auth.updateUser({ password: 'attacker-pw-123' })
    // Email logins are off at Supabase, so that password opens nothing. If it ever did,
    // the app would refuse the session (next test).
    const signIn = await anonClient().auth.signInWithPassword({ email: p.email, password: 'attacker-pw-123' })
    if (signIn.data.session) {
      expect((await call('GET', '/account', undefined, bearer(signIn.data.session.access_token))).status).toBe(401)
    }
    expect(signIn.error).toBeTruthy()
    expect((await call('POST', '/auth/password', { email: p.email, password: 'attacker-pw-123' })).status).toBe(401)
    expect((await call('GET', '/account', undefined, bearer(await tokenFor(p)))).status).toBe(200)
  })

  it('refuses a validly signed session whose amr includes "password" (real GoTrue)', async () => {
    const p = await newPerson()
    const ex = await call('POST', '/auth/exchange', { token: new URL(await linkFor(p, '/', new Date())).pathname.split('/').pop()! })
    const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString())
    expect(claims(ex.json.access_token).amr.map((a: { method: string }) => a.method)).not.toContain('password')
    expect((await call('GET', '/account', undefined, bearer(ex.json.access_token))).status).toBe(200)
    // Make the session look like a password sign-in, then refresh so GoTrue signs a new token from it.
    await sql`update auth.mfa_amr_claims set authentication_method = 'password'
              where session_id = ${claims(ex.json.access_token).session_id}`
    const refreshed = await anonClient().auth.refreshSession({ refresh_token: ex.json.refresh_token })
    const token = refreshed.data.session!.access_token
    expect(claims(token).amr.map((a: { method: string }) => a.method)).toContain('password')
    expect((await call('GET', '/account', undefined, bearer(token))).status).toBe(401)
  })

  it('rejects a short password and does not burn the token', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const token = await sensitiveToken(p.id)
    expect((await call('POST', '/account/password', { sensitiveToken: token, password: 'short' }, bearer(access))).status).toBe(400)
    expect((await call('POST', '/account/password', { sensitiveToken: token, password: 'long-enough-pw' }, bearer(access))).status).toBe(200)
  })

  it('tells the client to sign in again if the fresh session cannot be made', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const token = await sensitiveToken(p.id)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(service.auth.admin, 'generateLink').mockResolvedValue({ data: { properties: null, user: null }, error: { message: 'down' } } as never)
    const res = await call('POST', '/account/password', { sensitiveToken: token, password: 'long-enough-pw' }, bearer(access))
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ ok: true, signInAgain: true })
    expect(errors).toHaveBeenCalled()
    expect((await personRow(p.id)).password_hash).toBeTruthy()
  })
})

describe('delete account', () => {
  it('anonymizes the person, removes memberships, hands over events and keeps comments', async () => {
    const f = await christmasFixture()
    const alex = f.people.alex
    const access = await sessionFor(alex.id)
    const authId = (await personRow(alex.id)).auth_user_id
    await sql`update people set password_hash = 'scrypt$x$y' where id = ${alex.id}`
    await sql`insert into reply_tokens (person_id, idea_id, token) values (${alex.id}, ${f.ideas.scarfForPriya.id}, ${'rt-' + uniq()})`
    const oldLink = new URL(await linkFor(alex, '/', new Date())).pathname.split('/').pop()!
    const [earliest] = await sql`
      select person_id from event_members
      where event_id = ${f.eventId} and person_id <> ${alex.id} and participates and removed_at is null
      order by created_at, id limit 1`
    const commentsBefore = await sql`select id from comments where author_id = ${alex.id}`
    expect(commentsBefore.length).toBeGreaterThan(0)

    const res = await call('DELETE', '/account', { sensitiveToken: await sensitiveToken(alex.id) }, bearer(access))
    expect(res.status).toBe(200)

    const row = await personRow(alex.id)
    expect(row).toMatchObject({ name: 'Former member', email: null, photo_path: null, auth_user_id: null, password_hash: null, all_email_off: true })
    expect((await sql`select creator_id from events where id = ${f.eventId}`)[0].creator_id).toBe(earliest.person_id)
    expect(await sql`select 1 from event_members where person_id = ${alex.id} and removed_at is null`).toHaveLength(0)
    expect(await sql`select 1 from reply_tokens where person_id = ${alex.id} and revoked_at is null`).toHaveLength(0)
    expect(await sql`select 1 from comments where author_id = ${alex.id}`).toHaveLength(commentsBefore.length)
    expect((await service.auth.admin.getUserById(authId)).data.user).toBeNull()
    expect((await call('GET', '/account', undefined, bearer(access))).status).toBe(401)
    expect((await call('POST', '/auth/exchange', { token: oldLink })).status).toBe(410)
  })

  it('removes the person\'s avatar', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const up = await call('POST', '/account/photo', { contentType: 'image/png' }, bearer(access))
    await service.storage.from('avatars').uploadToSignedUrl(up.json.path, up.json.token, new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    await call('PATCH', '/account', { photoPath: up.json.path }, bearer(access))
    expect((await service.storage.from('avatars').exists(up.json.path)).data).toBe(true)
    await call('DELETE', '/account', { sensitiveToken: await sensitiveToken(p.id) }, bearer(access))
    expect((await service.storage.from('avatars').exists(up.json.path)).data).toBe(false)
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
      ['email', 'emailPreferences', 'emailStatus', 'eventPhotoPromptedAt', 'googleConnected', 'hasPassword', 'id', 'name', 'photoPromptedAt', 'photoUrl', 'shortName'],
    )
    expect(res.json).toMatchObject({
      id: f.people.priya.id, name: 'Priya', hasPassword: false, googleConnected: false, photoUrl: null,
      photoPromptedAt: null, eventPhotoPromptedAt: null, emailPreferences: { allEmailOff: false },
    })
  })

  it('keeps what a person goes by, or nothing when it is just the first word of their name', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    expect((await call('PATCH', '/account', { name: 'Robert Smith', shortName: ' Bob ' }, bearer(access))).status).toBe(200)
    expect((await personRow(p.id)).short_name).toBe('Bob')
    expect((await call('GET', '/account', undefined, bearer(access))).json).toMatchObject({ name: 'Robert Smith', shortName: 'Bob' })
    expect((await call('PATCH', '/account', { shortName: '' }, bearer(access))).status).toBe(200)
    expect((await personRow(p.id)).short_name).toBeNull()
    expect((await call('GET', '/account', undefined, bearer(access))).json.shortName).toBe('Robert')
    expect((await call('PATCH', '/account', { shortName: 'Robert' }, bearer(access))).status).toBe(200)
    expect((await personRow(p.id)).short_name).toBeNull()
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
    expect(up.json.path).toMatch(new RegExp(`^${p.id}/[0-9a-f-]{36}\\.png$`))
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

  it('redoes a photo with its own color profile in plain sRGB once its path is saved', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const p3 = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#c83c3c' } }).withIccProfile('p3').jpeg().toBuffer()
    expect((await sharp(p3).metadata()).icc).toBeDefined()
    const up = await call('POST', '/account/photo', { contentType: 'image/jpeg' }, bearer(access))
    expect((await service.storage.from('avatars').uploadToSignedUrl(up.json.path, up.json.token, new Blob([new Uint8Array(p3)], { type: 'image/jpeg' }))).error).toBeNull()
    expect((await call('PATCH', '/account', { photoPath: up.json.path }, bearer(access))).status).toBe(200)
    const { data } = await service.storage.from('avatars').download(up.json.path)
    const meta = await sharp(Buffer.from(await data!.arrayBuffer())).metadata()
    expect([meta.format, meta.icc]).toEqual(['jpeg', undefined])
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

  it('replaces an unconfirmed auth user with a password already on it (real admin API)', async () => {
    const p = await newPerson()
    const planted = await service.auth.admin.createUser({ email: p.email, password: 'planted-pw-123', email_confirm: false })
    expect(planted.data.user).toBeTruthy()
    // The attacker's account at the invited address must not survive the first real sign-in.
    const session = await tokenFor(p)
    expect((await call('GET', '/account', undefined, bearer(session))).status).toBe(200)
    const authId = (await personRow(p.id)).auth_user_id
    expect(authId).not.toBe(planted.data.user!.id)
    expect((await service.auth.admin.getUserById(planted.data.user!.id)).data.user).toBeNull()
    const signIn = await anonClient().auth.signInWithPassword({ email: p.email, password: 'planted-pw-123' })
    expect(signIn.data.session).toBeNull()
  })

  it('adopts an existing confirmed auth user', async () => {
    const p = await newPerson()
    const existing = await service.auth.admin.createUser({ email: p.email, email_confirm: true })
    expect(await ensureAuthUser((await Person.get(p.id))!)).toBe(existing.data.user!.id)
  })
})

describe('sign-in request timing and content', () => {
  it('does not wait for the mail send, and takes about the same time for known and unknown addresses', async () => {
    const p = await newPerson()
    setMailerForTest(async () => {
      await new Promise((r) => setTimeout(r, 1500))
      return { id: 'slow' }
    })
    const timed = async (email: string) => {
      const start = Date.now()
      const res = await app.request('/api/auth/request-link', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip() },
        body: JSON.stringify({ email }),
      })
      expect(res.status).toBe(200)
      return Date.now() - start
    }
    const known = await timed(p.email)
    const unknown = await timed(addr('ghost'))
    expect(known).toBeLessThan(1000)
    expect(known).toBeGreaterThanOrEqual(390)
    expect(unknown).toBeGreaterThanOrEqual(390)
    expect(Math.abs(known - unknown)).toBeLessThan(250)
    await backgroundSettled()
  })

  it('does not put a typed name, or the person’s name, in sign-up mail', async () => {
    const victim = await newPerson('Real Name')
    await call('POST', '/auth/signup', { name: 'Click http://evil.example.test now', email: victim.email })
    const fresh = addr('fresh')
    await call('POST', '/auth/signup', { name: 'Click http://evil.example.test now', email: fresh })
    const mail = await readTestMail()
    expect(mail).toHaveLength(2)
    for (const m of mail) {
      expect(m.text + m.html).not.toContain('evil.example.test')
      expect(m.text + m.html).not.toContain('Real Name')
    }
    expect((await personRow(victim.id)).name).toBe('Real Name')
  })
})

describe('next paths', () => {
  const hostile = [
    '//evil.example.test', '/\\evil.example.test', '/\t/evil.example.test', '/\n/evil.example.test',
    '/\r/evil.example.test', '/a\u0000b', 'https://evil.example.test', '/%2F/evil.example.test',
    '/%5Cevil.example.test', '/%09/evil.example.test', '/%0A/evil.example.test', '/%00', '/%252F/evil.example.test',
    '/%', 'javascript:alert(1)', '',
  ]
  const fine = ['/', '/events/1', '/events/1?tab=ideas', '/settings#top']

  it('turns anything that could leave the site into "/", and keeps ordinary paths', async () => {
    const p = await newPerson()
    for (const next of hostile) {
      const token = await LoginToken.create({ personId: p.id, purpose: 'email_link', next, now: new Date(), sentTo: p.email })
      const row = (await sql`select next from login_tokens where person_id = ${p.id} order by created_at desc limit 1`)[0]
      expect(row.next, JSON.stringify(next)).toBe('/')
      expect(token).toBeTruthy()
    }
    for (const next of fine) {
      await LoginToken.create({ personId: p.id, purpose: 'email_link', next, now: new Date(), sentTo: p.email })
      const row = (await sql`select next from login_tokens where person_id = ${p.id} order by created_at desc limit 1`)[0]
      expect(row.next).toBe(next)
    }
  })

  it('gives request-link the same 200 for known and unknown addresses with a NUL in next', async () => {
    const p = await newPerson()
    const known = await call('POST', '/auth/request-link', { email: p.email, next: '/a\u0000b' })
    const unknown = await call('POST', '/auth/request-link', { email: addr('ghost'), next: '/a\u0000b' })
    expect(known.status).toBe(200)
    expect(unknown.text).toBe(known.text)
    expect(mailTo(await readTestMail(), p.email)).toHaveLength(1)
  })
})

describe('photo upload limits', () => {
  it('limits upload URLs to 20 an hour per person and refuses other types', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    expect((await call('POST', '/account/photo', { contentType: 'application/pdf' }, bearer(access))).status).toBe(400)
    const statuses: number[] = []
    for (let i = 0; i < 22; i++) statuses.push((await call('POST', '/account/photo', {}, bearer(access))).status)
    expect(statuses.slice(0, 20).every((x) => x === 200)).toBe(true)
    expect(statuses.slice(20)).toEqual([429, 429])
  })
})

describe('account hardening', () => {
  it('gives 409, not 500, when an auth user holds the address with no person row (real admin API)', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    const held = addr('authonly')
    await service.auth.admin.createUser({ email: held, email_confirm: true })
    // At request time...
    const early = await call('POST', '/account/email', { sensitiveToken: await sensitiveToken(p.id), email: held.toUpperCase() }, bearer(access))
    expect(early.status).toBe(409)
    // ...and at confirm, when it was free at request time but taken since.
    const next = addr('later')
    await call('POST', '/account/email', { sensitiveToken: await sensitiveToken(p.id), email: next }, bearer(access))
    const token = /confirmEmail=([\w-]+)/.exec(mailTo(await readTestMail(), next)[0].text)![1]
    await service.auth.admin.createUser({ email: next, email_confirm: true })
    const res = await call('POST', '/account/email/confirm', { token }, bearer(access))
    expect(res.status).toBe(409)
    expect((await personRow(p.id)).email).toBe(p.email)
  })

  it("accepts only an avatar path under the person's own id, and leaves another person's avatar alone on delete", async () => {
    const a = await newPerson('A')
    const b = await newPerson('B')
    const accessA = await sessionFor(a.id)
    const accessB = await sessionFor(b.id)
    const up = await call('POST', '/account/photo', { contentType: 'image/png' }, bearer(accessA))
    await service.storage.from('avatars').uploadToSignedUrl(up.json.path, up.json.token, new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    // B can't claim A's uploaded file, nor an unprefixed path.
    expect((await call('PATCH', '/account', { photoPath: up.json.path }, bearer(accessB))).status).toBe(400)
    expect((await call('PATCH', '/account', { photoPath: up.json.path.split('/')[1] }, bearer(accessB))).status).toBe(400)
    expect((await personRow(b.id)).photo_path).toBeNull()
    expect((await call('PATCH', '/account', { photoPath: up.json.path }, bearer(accessA))).status).toBe(200)
    // Even if a stray row pointed B at A's file, deleting B leaves it alone.
    await sql`update people set photo_path = ${up.json.path} where id = ${b.id}`
    await call('DELETE', '/account', { sensitiveToken: await sensitiveToken(b.id) }, bearer(accessB))
    expect((await service.storage.from('avatars').exists(up.json.path)).data).toBe(true)
  })

  it('refuses a session when the login and the person name different addresses', async () => {
    const p = await newPerson()
    const access = await sessionFor(p.id)
    expect((await call('GET', '/account', undefined, bearer(access))).status).toBe(200)
    await sql`update people set email = ${addr('drift')} where id = ${p.id}`
    expect((await call('GET', '/account', undefined, bearer(access))).status).toBe(401)
  })

  it('does not issue a session when the address belongs to a different auth user than the one linked', async () => {
    const p = await newPerson()
    await sessionFor(p.id)
    const other = await service.auth.admin.createUser({ email: addr('other'), email_confirm: true })
    await sql`update people set auth_user_id = ${other.data.user!.id} where id = ${p.id}`
    await expect(issueSession((await Person.get(p.id))!)).rejects.toThrow(/does not match/)
  })

  it('treats a malformed stored hash as a wrong password', async () => {
    const good = await hashPassword('correct-horse')
    expect(await verifyPassword(good, 'correct-horse')).toBe(true)
    expect(good).toMatch(/^scrypt\$N=32768,r=8,p=1\$/)
    const [scheme, spec, salt, key] = good.split('$')
    for (const bad of [
      'scrypt$x$y', 'garbage', '', `${scheme}$${spec}$${salt}$`, `${scheme}$${spec}$${salt}$AAAA`,
      `${scheme}$N=3,r=8,p=1$${salt}$${key}`, `${scheme}$N=1073741824,r=8,p=1$${salt}$${key}`,
      `${scheme}$${spec}$AA$${key}`, `${good}$extra`,
    ]) {
      expect(await verifyPassword(bad, 'correct-horse'), bad).toBe(false)
    }
    expect(await verifyPassword(null, 'correct-horse')).toBe(false)
  })

  it('rejects control characters in an email with 400 before any lookup', async () => {
    const p = await newPerson()
    for (const email of [`${p.email}\u0000`, `a\u0000${p.email}`, `${p.email}\n`, `\t${p.email}`, `${p.email}\u007f`]) {
      for (const path of ['/auth/request-link', '/auth/password']) {
        expect((await call('POST', path, { email, password: 'x' })).status, JSON.stringify(email)).toBe(400)
      }
      expect((await call('POST', '/auth/signup', { email })).status).toBe(400)
    }
  })
})
