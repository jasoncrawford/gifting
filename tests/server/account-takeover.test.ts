import { createHmac, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { sql } from '../../server/db.js'
import { setMailerForTest, type OutgoingMail } from '../../server/email/mailer.js'
import { env } from '../../server/env.js'
import { hash, LoginToken } from '../../server/models/login-token.js'
import { Person } from '../../server/models/person.js'
import { anonClient, service } from '../../server/supabase.js'
import { bearer, tokenFor } from './helpers/auth.js'

// A held sign-in link must never survive its address being replaced. Both attacks run through the
// real routes: the attacker invents a person at an address they control, keeps the invitation's
// 30-day link unopened, makes the next mail bounce, then "corrects" the address.

afterEach(() => {
  setMailerForTest(null)
  vi.restoreAllMocks()
})

function sign(body: string) {
  const id = `msg_${randomUUID()}`
  const timestamp = Math.floor(Date.now() / 1000)
  const key = Buffer.from(env.RESEND_WEBHOOK_SECRET.replace(/^whsec_/, ''), 'base64')
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')
  return { 'svix-id': id, 'svix-timestamp': String(timestamp), 'svix-signature': `v1,${signature}` }
}

// A different client address each time, so the per-IP limit doesn't end a long race early.
let client = 0
const json = (method: string, path: string, body: unknown, token?: string) =>
  app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': `10.8.${Math.floor(client / 250)}.${(client++ % 250) + 1}`,
      ...(token ? bearer(token) : {}),
    },
    body: JSON.stringify(body),
  })

const linkIn = (m: OutgoingMail) => /\/l\/([A-Za-z0-9_-]+)/.exec(m.text)![1]

async function setup() {
  const mail: OutgoingMail[] = []
  setMailerForTest(async (m) => {
    mail.push(m)
    return { id: randomUUID() }
  })
  const s = randomUUID().slice(0, 8)
  const attacker = await Person.ensure({ name: 'Mallory', email: `mallory-${s}@example.test` })
  const attackerToken = await tokenFor(attacker)
  const puppetEmail = `puppet-${s}@evil.example.test`
  const made = await json('POST', '/api/events', {
    kind: 'one_time', title: 'Party', date: '2082-12-25', people: [{ name: 'Puppet', email: puppetEmail, participates: true }],
  }, attackerToken)
  expect(made.status).toBe(201)
  const { id: eventId } = (await made.json()) as { id: string }
  await backgroundSettled()
  const link = linkIn(mail.find((m) => m.to === puppetEmail)!)
  const puppet = (await Person.findByEmail(puppetEmail))!

  // The attacker's own mail server now refuses mail: Resend reports a permanent bounce.
  const raw = JSON.stringify({ type: 'email.bounced', data: { to: [puppetEmail], bounce: { type: 'Permanent' } } })
  const hook = await app.request('/api/webhooks/resend', { method: 'POST', headers: { 'content-type': 'application/json', ...sign(raw) }, body: raw })
  expect(hook.status).toBe(200)
  await backgroundSettled()
  const [reply] = await sql`insert into reply_tokens (person_id, token, kind) values (${puppet.id}, ${`held-${s}`}, 'digest') returning id`
  mail.length = 0
  return { s, attackerToken, eventId, link, puppet, puppetEmail, mail, heldReply: reply.id as string }
}

// What the attacker gets for the kept link: an expired answer and no session.
async function expectDead(link: string) {
  const ex = await json('POST', '/api/auth/exchange', { token: link })
  expect(ex.status).toBe(410)
  expect(await ex.json()).toEqual({ expired: true })
}

describe('a held sign-in link after a bounced address is corrected', () => {
  it('merge path: the link does not sign in as the account that holds the new address', async () => {
    const { s, attackerToken, eventId, link, puppet, puppetEmail, mail, heldReply } = await setup()
    const victim = await Person.ensure({ name: 'Victim', email: `victim-${s}@example.test` })
    await tokenFor(victim)

    const patched = await json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: victim.email }, attackerToken)
    expect(patched.status).toBe(200)
    await backgroundSettled()
    await expectDead(link)

    // The kept reply address is dead too, and is no longer usable under the merged person.
    const [reply] = await sql`select revoked_at from reply_tokens where id = ${heldReply}`
    expect(reply.revoked_at).not.toBeNull()

    // Asking for a fresh link can only ever mail the account's owner.
    const resent = await json('POST', '/api/auth/resend', { token: link })
    expect(resent.status).toBe(200)
    await backgroundSettled()
    expect(mail.map((m) => m.to).filter((to) => to === puppetEmail)).toEqual([])
    expect(mail.every((m) => m.to === victim.email)).toBe(true)
  })

  it('correction path: the link does not sign in under an unused address, while the new owner gets their own', async () => {
    const { s, attackerToken, eventId, link, puppet, mail, heldReply } = await setup()
    const newcomer = `newcomer-${s}@example.test`

    const patched = await json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: newcomer }, attackerToken)
    expect(patched.status).toBe(200)
    await backgroundSettled()
    await expectDead(link)
    const [reply] = await sql`select revoked_at from reply_tokens where id = ${heldReply}`
    expect(reply.revoked_at).not.toBeNull()

    // The person at the corrected address still gets in, with the link in their own invitation.
    const invite = mail.find((m) => m.to === newcomer)!
    const ex = await json('POST', '/api/auth/exchange', { token: linkIn(invite) })
    expect(ex.status).toBe(200)
    const session = (await ex.json()) as { access_token: string }
    const me = await app.request('/api/account', { headers: bearer(session.access_token) })
    expect(((await me.json()) as { email: string }).email).toBe(newcomer)
  })
})

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms))

// Waits until some query is blocked on a lock.
async function waitBlocked() {
  for (let i = 0; i < 200; i++) {
    const [r] = await sql`select count(*)::int as n from pg_locks where not granted`
    if (r.n > 0) return
    await sleep(20)
  }
  throw new Error('nothing blocked')
}

// Holds a lock on its own connection until released. It only stretches a window that exists anyway.
function hold(run: (tx: any) => Promise<unknown>) {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  let ready!: () => void
  const isReady = new Promise<void>((r) => { ready = r })
  const done = sql.begin(async (tx) => {
    await run(tx)
    ready()
    await gate
  })
  return { isReady, release, done }
}

// Lets endLinks run while the rest of the correction waits. FOR NO KEY UPDATE doesn't block the
// foreign key check of a token being inserted, so a link can be made in the gap.
const holdPerson = (id: string) => hold((tx) => tx`select 1 from people where id = ${id} for no key update`)
// The same gap in a merge, which touches event_members after ending links.
const holdMemberships = (id: string) => hold((tx) => tx`select 1 from event_members where person_id = ${id} for update`)

async function sessionFrom(res: Response) {
  const body = (await res.clone().json()) as { access_token?: string }
  if (!body.access_token) return null
  const me = await app.request('/api/account', { headers: bearer(body.access_token) })
  return me.status === 200 ? ((await me.json()) as { id: string; email: string }) : null
}

describe('a link made while an address is being replaced', () => {
  it('correction: a sign-in link mailed to the old address during the correction gives no session', async () => {
    const { s, attackerToken, eventId, puppet, puppetEmail, mail } = await setup()
    const newcomer = `newcomer-${s}@example.test`
    const h = holdPerson(puppet.id)
    await h.isReady
    const patch = json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: newcomer }, attackerToken)
    await waitBlocked()
    expect((await json('POST', '/api/auth/request-link', { email: puppetEmail })).status).toBe(200)
    await backgroundSettled()
    const held = mail.filter((m) => m.to === puppetEmail)
    expect(held).toHaveLength(1)
    h.release()
    await h.done
    expect((await patch).status).toBe(200)
    await backgroundSettled()
    const ex = await json('POST', '/api/auth/exchange', { token: linkIn(held[0]) })
    expect(ex.status).toBe(410)
    expect(await ex.json()).toEqual({ expired: true })
  })

  it('merge: a sign-in link mailed to the old address during the merge gives no session as the target', async () => {
    const { s, attackerToken, eventId, puppet, puppetEmail, mail } = await setup()
    const victim = await Person.ensure({ name: 'Victim', email: `victim-${s}@example.test` })
    await tokenFor(victim)
    const h = holdMemberships(puppet.id)
    await h.isReady
    const patch = json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: victim.email }, attackerToken)
    await waitBlocked()
    expect((await json('POST', '/api/auth/request-link', { email: puppetEmail })).status).toBe(200)
    await backgroundSettled()
    const held = mail.filter((m) => m.to === puppetEmail)
    expect(held).toHaveLength(1)
    h.release()
    await h.done
    expect((await patch).status).toBe(200)
    await backgroundSettled()
    const ex = await json('POST', '/api/auth/exchange', { token: linkIn(held[0]) })
    expect(ex.status).toBe(410)
    expect(await ex.json()).toEqual({ expired: true })
  })

  it('a correction that commits while the exchange checks the bearer token still refuses the link', async () => {
    const { s, attackerToken, eventId, link, puppet } = await setup()
    const real = service.auth.getClaims.bind(service.auth)
    let fired = false
    vi.spyOn(service.auth, 'getClaims').mockImplementation(async (t?: string) => {
      if (t === 'junk.junk.junk' && !fired) {
        fired = true
        const p = await json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: `newcomer-${s}@example.test` }, attackerToken)
        expect(p.status).toBe(200)
      }
      return real(t)
    })
    const ex = await json('POST', '/api/auth/exchange', { token: link }, 'junk.junk.junk')
    expect(fired).toBe(true)
    expect(ex.status).toBe(410)
  })

  it('a correction that commits after the check gives a session only for the address the link was mailed to', async () => {
    const { s, attackerToken, eventId, link, puppet } = await setup()
    const newcomer = `newcomer-${s}@example.test`
    const real = service.auth.admin.createUser.bind(service.auth.admin)
    let fired = false
    vi.spyOn(service.auth.admin, 'createUser').mockImplementation(async (attrs) => {
      if (!fired) {
        fired = true
        const p = await json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: newcomer }, attackerToken)
        expect(p.status).toBe(200)
      }
      return real(attrs)
    })
    const ex = await json('POST', '/api/auth/exchange', { token: link })
    expect(fired).toBe(true)
    expect(await sessionFrom(ex)).toBeNull()
  })

  it('a merge that commits after the check gives no session as the target', async () => {
    const { s, attackerToken, eventId, link, puppet } = await setup()
    const victim = await Person.ensure({ name: 'Victim', email: `victim-${s}@example.test` })
    await tokenFor(victim)
    const real = service.auth.admin.createUser.bind(service.auth.admin)
    let fired = false
    vi.spyOn(service.auth.admin, 'createUser').mockImplementation(async (attrs) => {
      if (!fired) {
        fired = true
        const p = await json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: victim.email }, attackerToken)
        expect(p.status).toBe(200)
      }
      return real(attrs)
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const ex = await json('POST', '/api/auth/exchange', { token: link })
    expect(fired).toBe(true)
    expect((await sessionFrom(ex))?.id).not.toBe(victim.id)
  })

  it('sensitive and email-change links made during a merge do nothing for the target', async () => {
    const { s, attackerToken, eventId, puppet, puppetEmail } = await setup()
    const victim = await Person.ensure({ name: 'Victim', email: `victim-${s}@example.test` })
    const victimToken = await tokenFor(victim)
    const h = holdMemberships(puppet.id)
    await h.isReady
    const patch = json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: victim.email }, attackerToken)
    await waitBlocked()
    const at = new Date()
    const sensitive = await LoginToken.create({ personId: puppet.id, purpose: 'sensitive', next: '/settings', now: at, sentTo: puppetEmail })
    const change = await LoginToken.create({
      personId: puppet.id, purpose: 'email_change', next: '/settings', now: at,
      newEmail: `evil-${s}@evil.example.test`, sentTo: `evil-${s}@evil.example.test`, requestedFrom: puppetEmail,
    })
    h.release()
    await h.done
    expect((await patch).status).toBe(200)
    await backgroundSettled()
    expect((await json('POST', '/api/account/email', { sensitiveToken: sensitive, email: `evil3-${s}@evil.example.test` }, victimToken)).status).toBe(403)
    expect((await json('POST', '/api/account/email/confirm', { token: change }, victimToken)).status).toBe(403)
    expect((await Person.get(victim.id))!.email).toBe(victim.email)
  })

  it('never gives a session in a plain race with the merge, with no locks and no help', async () => {
    let merged = 0
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const trial = async () => {
      const { s, attackerToken, eventId, puppet, puppetEmail, mail } = await setup()
      const victim = await Person.ensure({ name: 'Victim', email: `victim-${s}@example.test` })
      await tokenFor(victim)
      mail.length = 0
      return { attackerToken, eventId, puppet, puppetEmail, mail, victim }
    }
    // How long the merge takes here, with nothing racing it: the median of three. It sets where the
    // links start and how far each trial moves them.
    const takes: number[] = []
    for (let n = 0; n < 3; n++) {
      const { attackerToken, eventId, puppet, victim } = await trial()
      const start = performance.now()
      const res = await json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: victim.email }, attackerToken)
      takes.push(performance.now() - start)
      expect(res.status).toBe(200)
      await backgroundSettled()
    }
    const merge = takes.sort((a, b) => a - b)[1]
    // Only links made just before the person's row is deleted roll the merge back, and where that
    // moment falls depends on the machine and how busy it is. So the links follow it: after a merge
    // they go earlier (even before the merge starts), after a rollback later, until both outcomes
    // have happened enough times.
    const step = Math.max(2, merge / 12)
    let offset = merge / 2
    let rolledBack = 0
    let trials = 0
    while (trials < 60 && (merged < 5 || rolledBack < 5)) {
      trials++
      const i = trials
      const { attackerToken, eventId, puppet, puppetEmail, mail, victim } = await trial()
      // A negative offset sends the links first and holds the merge back.
      const patch = sleep(Math.max(0, -offset)).then(() =>
        json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: victim.email }, attackerToken))
      const asks = [0, 4, 8, 12, 16].map((ms) => sleep(Math.max(0, offset) + ms).then(() => json('POST', '/api/auth/request-link', { email: puppetEmail })))
      const [{ status }] = await Promise.all([patch, ...asks])
      await backgroundSettled()
      // A link made just before the person's row is deleted fails the merge's foreign key, and the
      // whole merge rolls back. The attacker then only ever holds a link to their own puppet.
      if (status === 200) merged++
      else rolledBack++
      offset += status === 200 ? -step : step
      for (const m of mail.filter((m) => m.to === puppetEmail)) {
        const ex = await json('POST', '/api/auth/exchange', { token: linkIn(m) })
        if (status === 200) expect(ex.status, `trial ${i}`).toBe(410)
        else expect((await sessionFrom(ex))?.id, `trial ${i}`).toBe(puppet.id)
      }
    }
    // Both outcomes must have happened, or the race proved nothing.
    const seen = `${merged} merges and ${rolledBack} rollbacks in ${trials} trials, the merge taking ${Math.round(merge)}ms`
    expect(merged, seen).toBeGreaterThanOrEqual(5)
    expect(rolledBack, seen).toBeGreaterThanOrEqual(5)
  }, 400_000)

  it('never gives a session in a plain race with the correction, with no locks and no help', async () => {
    for (let i = 0; i < 25; i++) {
      const { s, attackerToken, eventId, puppet, puppetEmail, mail } = await setup()
      mail.length = 0
      const base = 15 + (i % 5) * 6
      const patch = json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: `newcomer-${s}@example.test` }, attackerToken)
      const asks = [0, 4, 8, 12, 16].map((ms) => sleep(base + ms).then(() => json('POST', '/api/auth/request-link', { email: puppetEmail })))
      await Promise.all([patch, ...asks])
      await backgroundSettled()
      for (const m of mail.filter((m) => m.to === puppetEmail)) {
        const ex = await json('POST', '/api/auth/exchange', { token: linkIn(m) })
        expect(ex.status, `trial ${i}`).toBe(410)
      }
    }
  }, 280_000)
})

describe('what a link is bound to', () => {
  const invited = async () => {
    const s = randomUUID().slice(0, 8)
    const person = await Person.ensure({ name: 'Ivy', email: `ivy-${s}@example.test` })
    return { s, person }
  }
  const mint = (personId: string, sentTo: string, now = new Date()) =>
    LoginToken.create({ personId, purpose: 'email_link', next: '/', now, sentTo })

  it('opens for the address it was mailed to, ignoring case', async () => {
    const { person } = await invited()
    const ex = await json('POST', '/api/auth/exchange', { token: await mint(person.id, person.email!.toUpperCase()) })
    expect((await sessionFrom(ex))?.id).toBe(person.id)
  })

  it('refuses a link with no recorded address, or one for another address', async () => {
    const { s, person } = await invited()
    const noAddress = `raw-${s}`
    await sql`insert into login_tokens (person_id, token_hash, purpose, expires_at)
              values (${person.id}, ${hash(noAddress)}, 'email_link', now() + interval '1 day')`
    expect((await json('POST', '/api/auth/exchange', { token: noAddress })).status).toBe(410)
    const other = await mint(person.id, `someone-${s}@example.test`)
    expect((await json('POST', '/api/auth/exchange', { token: other })).status).toBe(410)
  })

  it('makes a signed-in owner re-request a link mailed to an old address, rather than opening it', async () => {
    const { s, person } = await invited()
    const other = await mint(person.id, `old-${s}@example.test`)
    expect((await json('POST', '/api/auth/exchange', { token: other }, await tokenFor(person))).status).toBe(410)
  })

  it('resend mails only the current address of the current owner', async () => {
    const { s, attackerToken, eventId, link, puppet, puppetEmail, mail } = await setup()
    const newcomer = `newcomer-${s}@example.test`
    await json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: newcomer }, attackerToken)
    await backgroundSettled()
    mail.length = 0
    expect((await json('POST', '/api/auth/resend', { token: link })).status).toBe(200)
    await backgroundSettled()
    expect(mail.map((m) => m.to)).toEqual([newcomer])
    expect(mail.map((m) => m.to)).not.toContain(puppetEmail)
    // That fresh link is bound to the new address, and works.
    const ex = await json('POST', '/api/auth/exchange', { token: linkIn(mail[0]) })
    expect((await sessionFrom(ex))?.email).toBe(newcomer)
  })
})

describe('mail settings after a correction', () => {
  it('starts the new address with mail on, since an opt-out belonged to the old one', async () => {
    const { s, attackerToken, eventId, puppet } = await setup()
    await sql`update people set all_email_off = true where id = ${puppet.id}`
    await sql`update event_members set digest_on = false where person_id = ${puppet.id}`
    await json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: `newcomer-${s}@example.test` }, attackerToken)
    expect((await Person.get(puppet.id))!.allEmailOff).toBe(false)
    expect((await sql`select digest_on from event_members where person_id = ${puppet.id}`)[0].digest_on).toBe(true)
  })

  it('keeps the opt-out when the same address is given back', async () => {
    const { attackerToken, eventId, puppet, puppetEmail } = await setup()
    await sql`update people set all_email_off = true where id = ${puppet.id}`
    await sql`update event_members set digest_on = false where person_id = ${puppet.id}`
    await json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: puppetEmail.toUpperCase() }, attackerToken)
    expect((await Person.get(puppet.id))!.allEmailOff).toBe(true)
    expect((await sql`select digest_on from event_members where person_id = ${puppet.id}`)[0].digest_on).toBe(false)
  })
})

// A login is linked to a row only while the row still has the address the login was made for, and an
// address is corrected only while nobody has signed in. Otherwise the row ends up holding the new address
// with the old address's login: the new owner can't sign in, and a pending change of the login's email
// would make its session pass as the person.
describe('an exchange racing an address correction', () => {
  const stuck = async (id: string) => {
    const row = (await Person.get(id))!
    if (!row.authUserId) return false
    const [user] = await sql`select email from auth.users where id = ${row.authUserId}`
    return user?.email?.toLowerCase() !== row.email?.toLowerCase()
  }

  // The new owner asks for a link and opens it: it must sign in as the person.
  async function newOwnerOpens(mail: OutgoingMail[], address: string, personId: string) {
    mail.length = 0
    const asked = await json('POST', '/api/auth/request-link', { email: address })
    expect(asked.status).toBe(200)
    await backgroundSettled()
    const m = mail.find((x) => x.to === address)
    expect(m).toBeDefined()
    const ex = await json('POST', '/api/auth/exchange', { token: linkIn(m!) })
    expect(ex.status).toBe(200)
    expect((await sessionFrom(ex))?.id).toBe(personId)
  }

  it('never leaves the row linked to the old address, in a plain race run 25 times', async () => {
    for (let i = 0; i < 25; i++) {
      const { s, attackerToken, eventId, puppet, link, mail } = await setup()
      const newcomer = `newcomer-${s}@example.test`
      const ex = json('POST', '/api/auth/exchange', { token: link })
      await sleep((i % 5) * 5)
      const patch = json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: newcomer }, attackerToken)
      const [e, p] = await Promise.all([ex, patch])
      await backgroundSettled()
      expect([200, 410]).toContain(e.status)
      expect([200, 403]).toContain(p.status)
      expect(await stuck(puppet.id)).toBe(false)
      const row = (await Person.get(puppet.id))!
      // Whichever won, the address is the new one or the person has signed in under the old one.
      if (p.status === 200) await newOwnerOpens(mail, newcomer, puppet.id)
      else expect(row.email).toBe(puppet.email)
    }
  }, 280_000)

  it('correction first: the exchange links nothing and answers 410, and the new owner signs in', async () => {
    const { s, attackerToken, eventId, link, puppet, mail } = await setup()
    const newcomer = `newcomer-${s}@example.test`
    const real = service.auth.admin.createUser.bind(service.auth.admin)
    let fired = false
    vi.spyOn(service.auth.admin, 'createUser').mockImplementation(async (attrs) => {
      if (!fired) {
        fired = true
        expect((await json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: newcomer }, attackerToken)).status).toBe(200)
      }
      return real(attrs)
    })
    const ex = await json('POST', '/api/auth/exchange', { token: link })
    expect(fired).toBe(true)
    expect(ex.status).toBe(410)
    expect((await Person.get(puppet.id))!.authUserId).toBeNull()
    await newOwnerOpens(mail, newcomer, puppet.id)
  })

  it('exchange first: a correction held until the link is made is refused, and the address is unchanged', async () => {
    const { attackerToken, eventId, link, puppet, puppetEmail, s } = await setup()
    const newcomer = `newcomer-${s}@example.test`
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let reached!: () => void
    const held = new Promise<void>((r) => (reached = r))
    const real = LoginToken.expireOpen.bind(LoginToken)
    vi.spyOn(LoginToken, 'expireOpen').mockImplementation(async (...args) => {
      reached()
      await gate
      return real(...args)
    })
    const patch = json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: newcomer }, attackerToken)
    await held
    const ex = await json('POST', '/api/auth/exchange', { token: link })
    expect(ex.status).toBe(200)
    release()
    const p = await patch
    expect(p.status).toBe(403)
    const row = (await Person.get(puppet.id))!
    expect(row.email).toBe(puppetEmail)
    expect(row.authUserId).not.toBeNull()
    expect(await stuck(puppet.id)).toBe(false)
  })

  it('does not sign in a verified login for the old address once the row has a new one', async () => {
    const { s, attackerToken, eventId, puppet, puppetEmail } = await setup()
    const newcomer = `newcomer-${s}@example.test`
    const made = await service.auth.admin.createUser({ email: puppetEmail, email_confirm: true })
    const sess = await service.auth.admin.generateLink({ type: 'magiclink', email: puppetEmail })
    const { data } = await anonClient().auth.verifyOtp({
      token_hash: sess.data!.properties!.hashed_token, type: 'email',
    })
    const token = data.session!.access_token
    const real = Person.findByEmail.bind(Person)
    let fired = false
    vi.spyOn(Person, 'findByEmail').mockImplementation(async (email, tx) => {
      const found = await real(email, tx)
      if (!fired && found?.id === puppet.id) {
        fired = true
        expect((await json('PATCH', `/api/events/${eventId}/members/${puppet.id}`, { email: newcomer }, attackerToken)).status).toBe(200)
      }
      return found
    })
    const me = await app.request('/api/account', { headers: bearer(token) })
    expect(fired).toBe(true)
    expect(me.status).toBe(401)
    expect((await Person.get(puppet.id))!.authUserId).toBeNull()
    expect(made.data.user).toBeTruthy()
  })
})
