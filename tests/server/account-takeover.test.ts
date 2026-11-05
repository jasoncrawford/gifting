import { createHmac, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { sql } from '../../server/db.js'
import { setMailerForTest, type OutgoingMail } from '../../server/email/mailer.js'
import { env } from '../../server/env.js'
import { Person } from '../../server/models/person.js'
import { bearer, tokenFor } from './helpers/auth.js'

// A held sign-in link must never survive its address being replaced. Both attacks run through the
// real routes: the attacker invents a person at an address they control, keeps the invitation's
// 30-day link unopened, makes the next mail bounce, then "corrects" the address.

afterEach(() => setMailerForTest(null))

function sign(body: string) {
  const id = `msg_${randomUUID()}`
  const timestamp = Math.floor(Date.now() / 1000)
  const key = Buffer.from(env.RESEND_WEBHOOK_SECRET.replace(/^whsec_/, ''), 'base64')
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')
  return { 'svix-id': id, 'svix-timestamp': String(timestamp), 'svix-signature': `v1,${signature}` }
}

const json = (method: string, path: string, body: unknown, token?: string) =>
  app.request(path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? bearer(token) : {}) },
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
