import { createHmac, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../server/app.js'
import { setClockForTest } from '../../server/clock.js'
import { replyAddress } from '../../server/email/headers.js'
import { setInboundFetchersForTest } from '../../server/routes/webhooks.js'
import { ReplyToken } from '../../server/models/reply-token.js'
import { backgroundSettled } from '../../server/background.js'
import { sql } from '../../server/db.js'
import { setMailerForTest, type OutgoingMail } from '../../server/email/mailer.js'
import { flushOutbox, queueOutbox } from '../../server/email/outbox.js'
import { env } from '../../server/env.js'
import { bearer, tokenFor } from './helpers/auth.js'
import { setSignalerForTest, type SignalMessage } from '../../server/realtime/signal.js'
import { Person } from '../../server/models/person.js'
import { christmasFixture } from './helpers/fixtures.js'

afterEach(() => {
  setMailerForTest(null)
  setInboundFetchersForTest(null)
  setClockForTest()
  vi.restoreAllMocks()
})

const nowSeconds = () => Math.floor(Date.now() / 1000)

// A Svix-style signature, as Resend sends: HMAC-SHA256 over "id.timestamp.body" with the decoded secret.
function sign(body: string, opts: { id?: string; timestamp?: number; secret?: string } = {}) {
  const id = opts.id ?? `msg_${randomUUID()}`
  const timestamp = opts.timestamp ?? nowSeconds()
  const key = Buffer.from((opts.secret ?? env.RESEND_WEBHOOK_SECRET).replace(/^whsec_/, ''), 'base64')
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')
  return { 'svix-id': id, 'svix-timestamp': String(timestamp), 'svix-signature': `v1,${signature}` }
}

async function post(body: unknown, headers?: Record<string, string>) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  const res = await app.request('/api/webhooks/resend', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(headers ?? sign(raw)) },
    body: raw,
  })
  return { status: res.status, text: await res.text() }
}

const bounced = (to: string[], type = 'Permanent') => ({
  type: 'email.bounced',
  created_at: new Date().toISOString(),
  data: {
    email_id: randomUUID(), message_id: randomUUID(), created_at: new Date().toISOString(), from: 'x@y.test',
    to, subject: 'Hello', bounce: { type, subType: 'General', message: 'The recipient does not exist.' },
  },
})
const complained = (to: string[]) => ({
  type: 'email.complained',
  created_at: new Date().toISOString(),
  data: { email_id: randomUUID(), message_id: randomUUID(), created_at: new Date().toISOString(), from: 'x@y.test', to, subject: 'Hello' },
})

const statusOf = async (id: string) => (await sql`select email_status from people where id = ${id}`)[0].email_status as string

describe('POST /api/webhooks/resend: signature', () => {
  it('rejects a missing, wrong, tampered or stale signature with 401 and changes nothing', async () => {
    const f = await christmasFixture()
    const sam = f.people.sam
    const raw = JSON.stringify(bounced([sam.email!]))
    const wrongSecret = 'whsec_' + Buffer.from('some other secret').toString('base64')
    const cases: [string, Record<string, string>, string][] = [
      ['no headers', {}, raw],
      ['wrong secret', sign(raw, { secret: wrongSecret }), raw],
      ['tampered body', sign(raw), raw.replace('Permanent', 'Transient ')],
      ['stale timestamp', sign(raw, { timestamp: nowSeconds() - 3600 }), raw],
      ['future timestamp', sign(raw, { timestamp: nowSeconds() + 3600 }), raw],
      ['garbage signature', { ...sign(raw), 'svix-signature': 'v1,AAAA' }, raw],
      ['missing timestamp', Object.fromEntries(Object.entries(sign(raw)).filter(([k]) => k !== 'svix-timestamp')), raw],
    ]
    for (const [label, headers, body] of cases) {
      expect((await post(body, headers)).status, label).toBe(401)
    }
    expect(await statusOf(sam.id)).toBe('ok')
  })

  it('takes no session, and an invalid JSON body with a good signature is a 400', async () => {
    const f = await christmasFixture()
    const res = await post(bounced([f.people.sam.email!]))
    expect(res.status).toBe(200)
    expect((await post('not json')).status).toBe(400)
  })

  it('answers 401 when no secret is configured', async () => {
    const raw = JSON.stringify(bounced(['nobody@example.test']))
    const headers = sign(raw)
    const saved = env.RESEND_WEBHOOK_SECRET
    ;(env as { RESEND_WEBHOOK_SECRET: string }).RESEND_WEBHOOK_SECRET = ''
    try {
      expect((await post(raw, headers)).status).toBe(401)
    } finally {
      ;(env as { RESEND_WEBHOOK_SECRET: string }).RESEND_WEBHOOK_SECRET = saved
    }
  })
})

describe('POST /api/webhooks/resend: bounces and complaints', () => {
  it('marks a permanent bounce, matching the address in any case, and is idempotent', async () => {
    const f = await christmasFixture()
    const sam = f.people.sam
    const event = bounced([sam.email!.toUpperCase()])
    expect((await post(event)).status).toBe(200)
    expect(await statusOf(sam.id)).toBe('bounced')
    expect((await post(event)).status).toBe(200)
    expect(await statusOf(sam.id)).toBe('bounced')
    expect(await statusOf(f.people.priya.id)).toBe('ok')
  })

  it('ignores transient and undetermined bounces', async () => {
    const f = await christmasFixture()
    for (const type of ['Transient', 'Undetermined', 'whatever']) {
      expect((await post(bounced([f.people.sam.email!], type))).status).toBe(200)
    }
    expect(await statusOf(f.people.sam.id)).toBe('ok')
  })

  it('ignores a bounce with no bounce details', async () => {
    const f = await christmasFixture()
    const event = bounced([f.people.sam.email!]) as any
    delete event.data.bounce
    expect((await post(event)).status).toBe(200)
    expect(await statusOf(f.people.sam.id)).toBe('ok')
  })

  it('marks a complaint, and a later or repeated bounce does not downgrade it', async () => {
    const f = await christmasFixture()
    const sam = f.people.sam
    expect((await post(complained([sam.email!]))).status).toBe(200)
    expect(await statusOf(sam.id)).toBe('complained')
    expect((await post(bounced([sam.email!]))).status).toBe(200)
    expect(await statusOf(sam.id)).toBe('complained')
    expect((await post(complained([sam.email!]))).status).toBe(200)
    expect(await statusOf(sam.id)).toBe('complained')
  })

  it('a complaint after a bounce replaces it', async () => {
    const f = await christmasFixture()
    await post(bounced([f.people.sam.email!]))
    await post(complained([f.people.sam.email!]))
    expect(await statusOf(f.people.sam.id)).toBe('complained')
  })

  it('handles every recipient on one event', async () => {
    const f = await christmasFixture()
    await post(bounced([f.people.sam.email!, f.people.dana.email!, 'nobody@example.test']))
    expect(await statusOf(f.people.sam.id)).toBe('bounced')
    expect(await statusOf(f.people.dana.id)).toBe('bounced')
  })

  it('answers 200 and does nothing for an unknown address, an unknown type, and odd shapes, and logs no address', async () => {
    const f = await christmasFixture()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const stranger = `stranger-${randomUUID().slice(0, 8)}@example.test`
      expect((await post(bounced([stranger]))).status).toBe(200)
      expect((await post({ type: 'email.opened', data: { to: [f.people.sam.email] } })).status).toBe(200)
      expect((await post({ type: 'email.bounced', data: { to: 'sam', bounce: { type: 'Permanent' } } })).status).toBe(200)
      expect((await post({ type: 'email.bounced' })).status).toBe(200)
      expect((await post({})).status).toBe(200)
      const logged = JSON.stringify([log.mock.calls, warn.mock.calls, error.mock.calls])
      expect(logged).not.toContain(stranger)
      expect(logged).not.toContain(f.people.sam.email!)
    } finally {
      log.mockRestore(); warn.mockRestore(); error.mockRestore()
    }
    expect(await statusOf(f.people.sam.id)).toBe('ok')
  })

  it('does not touch a person who was deleted', async () => {
    const f = await christmasFixture()
    const [row] = await sql`select email from people where id = ${f.people.sam.id}`
    await sql`update people set deleted_at = now() where id = ${f.people.sam.id}`
    await post(bounced([row.email]))
    expect(await statusOf(f.people.sam.id)).toBe('ok')
  })

  it('marks only the address the person has now', async () => {
    const f = await christmasFixture()
    const oldAddress = f.people.sam.email!
    await sql`update people set email = ${`new-${randomUUID().slice(0, 8)}@example.test`} where id = ${f.people.sam.id}`
    await post(bounced([oldAddress]))
    expect(await statusOf(f.people.sam.id)).toBe('ok')
  })
})

describe('what a bounce changes', () => {
  async function view(viewer: { id: string }, eventId: string) {
    const res = await app.request(`/api/events/${eventId}`, { headers: bearer(await tokenFor(viewer)) })
    expect(res.status).toBe(200)
    return (await res.json()) as { members: { person: { id: string }; emailProblem: boolean; canCorrectEmail: boolean }[] }
  }
  const member = (v: Awaited<ReturnType<typeof view>>, id: string) => v.members.find((m) => m.person.id === id)!

  it('shows a bounce to everyone on the event, including the recipient, and a complaint to no one', async () => {
    const f = await christmasFixture()
    const { alex, priya, sam, dana } = f.people
    await post(bounced([sam.email!]))
    await post(complained([dana.email!]))
    for (const viewer of [alex, priya]) {
      const v = await view(viewer, f.eventId)
      expect(member(v, sam.id)).toMatchObject({ emailProblem: true, canCorrectEmail: true })
      expect(member(v, dana.id)).toMatchObject({ emailProblem: false, canCorrectEmail: false })
      expect(member(v, alex.id).emailProblem).toBe(false)
    }
  })

  it('offers no correction for someone who has signed in', async () => {
    const f = await christmasFixture()
    const { alex, sam } = f.people
    await sql`update people set auth_user_id = ${randomUUID()} where id = ${sam.id}`
    await post(bounced([sam.email!]))
    expect(member(await view(alex, f.eventId), sam.id)).toMatchObject({ emailProblem: true, canCorrectEmail: false })
  })

  it('shows the person their own problem in their account, for a bounce and a complaint', async () => {
    const f = await christmasFixture()
    const { sam, dana, priya } = f.people
    await post(bounced([sam.email!]))
    await post(complained([dana.email!]))
    const account = async (p: { id: string }) =>
      (await (await app.request('/api/account', { headers: bearer(await tokenFor(p)) })).json()) as { emailStatus: string }
    expect((await account(sam)).emailStatus).toBe('bounced')
    expect((await account(dana)).emailStatus).toBe('complained')
    expect((await account(priya)).emailStatus).toBe('ok')
  })

  it('lets a participant correct the address of someone who never signed in, which resets the status', async () => {
    const f = await christmasFixture()
    const { alex, sam } = f.people
    await post(bounced([sam.email!]))
    const fresh = `sam-fixed-${randomUUID().slice(0, 8)}@example.test`
    const res = await app.request(`/api/events/${f.eventId}/members/${sam.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...bearer(await tokenFor(alex)) },
      body: JSON.stringify({ email: fresh }),
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as any).member).toMatchObject({ emailProblem: false })
    expect(await statusOf(sam.id)).toBe('ok')
    expect((await sql`select email from people where id = ${sam.id}`)[0].email).toBe(fresh)
    // A new bounce on the new address is noticed again.
    await post(bounced([fresh]))
    expect(await statusOf(sam.id)).toBe('bounced')
  })

  it('does not let a participant change an address that is not bouncing, a complained one, or a signed-in person’s', async () => {
    const f = await christmasFixture()
    const { alex, sam, dana, ruth } = f.people
    const patch = async (id: string) =>
      app.request(`/api/events/${f.eventId}/members/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...bearer(await tokenFor(alex)) },
        body: JSON.stringify({ email: `x-${randomUUID().slice(0, 8)}@example.test` }),
      })
    expect((await patch(sam.id)).status).toBe(400)
    await post(complained([dana.email!]))
    expect((await patch(dana.id)).status).toBe(400)
    await sql`update people set auth_user_id = ${randomUUID()} where id = ${ruth.id}`
    await post(bounced([ruth.email!]))
    expect((await patch(ruth.id)).status).toBe(403)
    expect(await statusOf(ruth.id)).toBe('bounced')
  })

  it('resets the status whenever the address changes, the way account settings do', async () => {
    const f = await christmasFixture()
    const { sam } = f.people
    await post(complained([sam.email!]))
    await (await Person.get(sam.id))!.changeEmail(sam.email!, new Date())
    expect(await statusOf(sam.id)).toBe('ok')
  })

  it('signals the people on the event when an address bounces, with only the event id, and not for a complaint', async () => {
    const f = await christmasFixture()
    const { alex, sam, dana } = f.people
    await tokenFor(alex)
    const [{ auth_user_id }] = await sql`select auth_user_id from people where id = ${alex.id}`
    const sent: SignalMessage[] = []
    setSignalerForTest(async (m) => void sent.push(...m))
    try {
      await post(complained([dana.email!]))
      await backgroundSettled()
      expect(sent).toEqual([])
      await post(bounced([sam.email!]))
      await backgroundSettled()
      expect(sent).toEqual([{ topic: `user:${auth_user_id}`, event: 'changed', payload: { eventId: f.eventId } }])
      // Repeats change nothing, so they say nothing.
      sent.length = 0
      await post(bounced([sam.email!]))
      await backgroundSettled()
      expect(sent).toEqual([])
    } finally {
      setSignalerForTest()
    }
  })
})

describe('mail to a bouncing address', () => {
  const capture = () => {
    const sent: OutgoingMail[] = []
    setMailerForTest(async (m) => {
      sent.push(m)
      return { id: randomUUID() }
    })
    return sent
  }
  const queue = async (personId: string, kind: string, payload: object) =>
    (await queueOutbox(sql, { personId, kind: kind as never, dedupeKey: `t:${randomUUID()}`, payload }))!

  it('drops a comment notification, but still tries an invitation, a sign-in link and a bounce-back note', async () => {
    const f = await christmasFixture()
    const { sam, alex } = f.people
    const idea = f.ideas.scarfForPriya
    const comment = await queue(sam.id, 'comment', { ideaId: idea.id, commentId: idea.commentIds[0] })
    await post(bounced([sam.email!]))
    await backgroundSettled()
    const others = [
      await queue(sam.id, 'invitation', { eventId: f.eventId, personId: sam.id, inviterId: alex.id }),
      await queue(sam.id, 'sign_in', { purpose: 'sign_in', next: '/' }),
      await queue(sam.id, 'bounce_back', { reason: 'empty' }),
    ]
    const sent = capture()
    const result = await flushOutbox(20, new Date(), { ids: [comment, ...others] })
    expect(result).toMatchObject({ sent: 3, dropped: 1, failed: 0 })
    expect(sent.map((m) => m.to)).toEqual([sam.email, sam.email, sam.email])
    expect((await sql`select dropped_at from email_outbox where id = ${comment}`)[0].dropped_at).not.toBeNull()
  })
})

describe('POST /api/webhooks/resend: email.received', () => {
  const received = (from: string, to: string[], extra: object = {}) => ({
    type: 'email.received',
    created_at: new Date().toISOString(),
    data: {
      email_id: randomUUID(), created_at: new Date().toISOString(), from, to, cc: [], bcc: [], received_for: to,
      message_id: `<${randomUUID()}@mail.example.test>`, subject: 'Re: Gift idea', attachments: [], ...extra,
    },
  })
  const serve = (headers: Record<string, string> = {}, text = 'Count me in.') =>
    setInboundFetchersForTest({
      fetchEmail: async () => ({ from: '', to: [], cc: [], text, html: null, headers, authentication: { dmarc: 'pass' } }),
      fetchAttachments: async () => [],
    })
  const posted = async (ideaId: string) =>
    (await sql`select 1 from comments where idea_id = ${ideaId} and source = 'email'`).length

  it('needs a valid signature like every other event', async () => {
    const f = await christmasFixture()
    const raw = JSON.stringify(received(f.people.ruth.email!, ['x@example.test']))
    expect((await post(raw, {})).status).toBe(401)
  })

  it('posts the reply before it answers 200', async () => {
    setClockForTest(() => new Date('2026-11-10T15:00:00Z'))
    setMailerForTest(async () => ({ id: randomUUID() }))
    const f = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const token = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    serve()
    const res = await post(received(f.people.ruth.email!, [replyAddress(token)]))
    expect(res.status).toBe(200)
    // No waiting: it was done by the time the response came.
    expect(await posted(idea.id)).toBe(1)
    await backgroundSettled()
  })

  it('answers 200 for a rejected reply, so Resend does not retry it', async () => {
    setClockForTest(() => new Date('2026-11-10T15:00:00Z'))
    const sent: OutgoingMail[] = []
    setMailerForTest(async (m) => {
      sent.push(m)
      return { id: randomUUID() }
    })
    const f = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const token = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    serve()
    expect((await post(received('mallory@example.test', [replyAddress(token)]))).status).toBe(200)
    expect((await post(received(f.people.ruth.email!, [`reply+${'b'.repeat(40)}@${env.MAIL_DOMAIN}`]))).status).toBe(200)
    expect((await post(received(f.people.ruth.email!, ['nobody@example.test']))).status).toBe(200)
    serve({ 'Auto-Submitted': 'auto-replied' })
    expect((await post(received(f.people.ruth.email!, [replyAddress(token)]))).status).toBe(200)
    expect((await post({ type: 'email.received', data: {} })).status).toBe(200)
    await backgroundSettled()
    expect(await posted(idea.id)).toBe(0)
    expect(sent.map((m) => m.to)).toEqual([f.people.ruth.email])
  })

  it('answers 500 on a real failure, so Resend sends it again, and the second delivery works', async () => {
    setClockForTest(() => new Date('2026-11-10T15:00:00Z'))
    setMailerForTest(async () => ({ id: randomUUID() }))
    const f = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const token = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    const event = received(f.people.ruth.email!, [replyAddress(token)])
    const raw = JSON.stringify(event)
    const headers = sign(raw)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    setInboundFetchersForTest({ fetchEmail: async () => { throw new Error('Resend is down') }, fetchAttachments: async () => [] })
    expect((await post(raw, headers)).status).toBe(500)
    expect(await posted(idea.id)).toBe(0)
    serve()
    expect((await post(raw, headers)).status).toBe(200)
    expect((await post(raw, headers)).status).toBe(200)
    await backgroundSettled()
    expect(await posted(idea.id)).toBe(1)
  })
})
