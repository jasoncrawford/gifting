import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ws from 'ws'
import { sql } from '../../server/db.js'
import { env } from '../../server/env.js'
import { clearTestMail, mailer, readTestMail, setMailerForTest } from '../../server/email/mailer.js'
import { flushOutbox } from '../../server/email/outbox.js'
import { MAX_ATTEMPTS } from '../../server/models/outbox.js'
import { backgroundSettled } from '../../server/background.js'
import { mutate as mutateNow } from '../../server/mutate.js'
import { setSignalerForTest, type SignalMessage } from '../../server/realtime/signal.js'
import type { IdeaFacts } from '../../server/policy/visibility.js'
import { christmasFixture, type FixturePerson } from './helpers/fixtures.js'

// Post-commit mail and signals run in the background; tests wait for them.
const mutate: typeof mutateNow = async (fn, opts) => {
  const result = await mutateNow(fn, opts)
  await backgroundSettled()
  return result
}

type Christmas = Awaited<ReturnType<typeof christmasFixture>>

// Give everyone except Raj a login id.
async function withLogins(f: Christmas): Promise<Record<string, string>> {
  const auth: Record<string, string> = {}
  for (const [key, p] of Object.entries(f.people) as [string, FixturePerson][]) {
    if (key === 'raj') continue
    auth[key] = randomUUID()
    await sql`update people set auth_user_id = ${auth[key]} where id = ${p.id}`
  }
  return auth
}

const factsFor = (f: Christmas, idea: keyof Christmas['ideas']): IdeaFacts => ({
  recipientId: f.ideas[idea].recipientId,
  suggestedBy: f.ideas[idea].suggestedBy,
  recipientActive: true,
})

// Far enough apart that each flush finds the row due again.
const afterBackoff = (i: number) => new Date(Date.now() + i * 48 * 3_600_000)

const outboxRow = async (dedupeKey: string) =>
  (await sql`select * from email_outbox where dedupe_key = ${dedupeKey}`)[0]

let sent: SignalMessage[]
let errors: ReturnType<typeof vi.spyOn>
beforeEach(async () => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  sent = []
  setSignalerForTest(async (m) => void sent.push(...m))
  setMailerForTest(null)
  await clearTestMail()
  await sql`delete from email_outbox`
})
afterEach(() => {
  errors.mockRestore()
  setSignalerForTest()
  setMailerForTest(null)
})

describe('mutate', () => {
  it('rolls back activity and outbox, and sends nothing, when fn throws', async () => {
    const f = await christmasFixture()
    const key = `t:${randomUUID()}`
    await expect(
      mutate(async (ctx) => {
        await ctx.log({ eventId: f.eventId, actorId: f.people.alex.id, kind: 'x' })
        await ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: key, payload: {}, sendNow: true })
        ctx.signal({ eventId: f.eventId, kind: 'event_changed', idea: null, actorId: f.people.alex.id })
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(await sql`select 1 from activity_log where event_id = ${f.eventId}`).toHaveLength(0)
    expect(await outboxRow(key)).toBeUndefined()
    expect(await readTestMail()).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('log returns the new activity row id', async () => {
    const f = await christmasFixture()
    const id = await mutate((ctx) =>
      ctx.log({ eventId: f.eventId, actorId: f.people.alex.id, kind: 'x', details: { a: 1 } }),
    )
    const [row] = await sql`select * from activity_log where id = ${id}`
    expect(row.details).toEqual({ a: 1 })
  })

  it('sends sendNow emails after commit and sets sent_at', async () => {
    const f = await christmasFixture()
    const key = `t:${randomUUID()}`
    await mutate((ctx) =>
      ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: key, payload: {}, sendNow: true }),
    )
    expect((await outboxRow(key)).sent_at).not.toBeNull()
    const mail = await readTestMail()
    expect(mail).toHaveLength(1)
    expect(mail[0].to).toBe(f.people.alex.email)
  })

  it('leaves emails without sendNow queued', async () => {
    const f = await christmasFixture()
    const key = `t:${randomUUID()}`
    await mutate((ctx) => ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: key, payload: {} }))
    expect((await outboxRow(key)).sent_at).toBeNull()
    expect(await readTestMail()).toHaveLength(0)
  })

  it('a failed send leaves sent_at null, counts the attempt and does not fail the mutation', async () => {
    const f = await christmasFixture()
    const key = `t:${randomUUID()}`
    setMailerForTest(async () => {
      throw new Error('smtp down')
    })
    await expect(
      mutate(async (ctx) => {
        await ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: key, payload: {}, sendNow: true })
        return 'ok'
      }),
    ).resolves.toBe('ok')
    const row = await outboxRow(key)
    expect(row.sent_at).toBeNull()
    expect(row.dropped_at).toBeNull()
    expect(row.attempts).toBe(1)
    expect(errors).toHaveBeenCalled()
  })

  it('returns before a hanging send settles, leaving the email for the cron', async () => {
    const f = await christmasFixture()
    const key = `t:${randomUUID()}`
    let release!: () => void
    setMailerForTest(() => new Promise((_, reject) => { release = () => reject(new Error('released')) }))
    const started = Date.now()
    await mutateNow((ctx) =>
      ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: key, payload: {}, sendNow: true }),
    )
    expect(Date.now() - started).toBeLessThan(1000)
    expect((await outboxRow(key)).sent_at).toBeNull()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release()
    await backgroundSettled()
    expect((await outboxRow(key)).sent_at).toBeNull()
  })

  it('does not start a send once the background deadline has passed', async () => {
    const f = await christmasFixture()
    const keys = [`t:${randomUUID()}`, `t:${randomUUID()}`]
    // The first send takes "six seconds", so the second must not start.
    setMailerForTest(async () => {
      vi.setSystemTime(Date.now() + 6000)
      return { id: 'slow' }
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await mutateNow(async (ctx) => {
        for (const k of keys) await ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: k, payload: {}, sendNow: true })
      })
      await backgroundSettled()
    } finally {
      vi.useRealTimers()
    }
    const rows = await Promise.all(keys.map(outboxRow))
    expect(rows.filter((r) => r.sent_at !== null)).toHaveLength(1)
    expect(rows.filter((r) => r.sent_at === null && r.attempts === 0)).toHaveLength(1)
  })

  it('ignores a duplicate dedupeKey', async () => {
    const f = await christmasFixture()
    const key = `t:${randomUUID()}`
    await mutate(async (ctx) => {
      await ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: key, payload: { n: 1 } })
      await ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: key, payload: { n: 2 }, sendNow: true })
    })
    await mutate((ctx) =>
      ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: key, payload: { n: 3 }, sendNow: true }),
    )
    const rows = await sql`select * from email_outbox where dedupe_key = ${key}`
    expect(rows).toHaveLength(1)
    expect(rows[0].payload).toEqual({ n: 1 })
    expect(rows[0].sent_at).toBeNull()
    expect(await readTestMail()).toHaveLength(0)
  })
})

describe('signals', () => {
  it('decided reaches participants with logins except the recipient, with exactly {eventId, ideaId}', async () => {
    const f = await christmasFixture()
    const auth = await withLogins(f)
    await mutate(async (ctx) =>
      ctx.signal({
        eventId: f.eventId,
        ideaId: f.ideas.scarfForPriya.id,
        kind: 'decided',
        idea: factsFor(f, 'scarfForPriya'),
        actorId: f.people.alex.id,
      }),
    )
    const topics = sent.map((m) => m.topic).sort()
    const expected = ['alex', 'sam', 'dana', 'ruth', 'walt', 'mei'].map((k) => `user:${auth[k]}`).sort()
    expect(topics).toEqual(expected) // not Priya, Raj (no login) or Zoe (not participating)
    for (const m of sent) {
      expect(m.event).toBe('changed')
      expect(m.payload).toStrictEqual({ eventId: f.eventId, ideaId: f.ideas.scarfForPriya.id })
    }
  })

  it('omits ideaId when absent', async () => {
    const f = await christmasFixture()
    await withLogins(f)
    await mutate(async (ctx) =>
      ctx.signal({ eventId: f.eventId, kind: 'event_changed', idea: null, actorId: f.people.alex.id }),
    )
    expect(sent.length).toBe(7)
    for (const m of sent) expect(m.payload).toStrictEqual({ eventId: f.eventId })
  })

  it('recipient_only reaches just the recipient, and only if participating', async () => {
    const f = await christmasFixture()
    const auth = await withLogins(f)
    const facts = factsFor(f, 'bootsForPriya')
    await mutate(async (ctx) =>
      ctx.signal({ eventId: f.eventId, ideaId: f.ideas.bootsForPriya.id, kind: 'recipient_reordered', idea: facts, actorId: f.people.priya.id }),
    )
    expect(sent.map((m) => m.topic)).toEqual([`user:${auth.priya}`])

    sent.length = 0
    await sql`update event_members set participates = false where event_id = ${f.eventId} and person_id = ${f.people.priya.id}`
    await mutate(async (ctx) =>
      ctx.signal({ eventId: f.eventId, ideaId: f.ideas.bootsForPriya.id, kind: 'recipient_reordered', idea: facts, actorId: f.people.priya.id }),
    )
    expect(sent).toHaveLength(0)
  })

  it('dedupes per person for the same event and idea, but not across ideas', async () => {
    const f = await christmasFixture()
    await withLogins(f)
    await mutate(async (ctx) => {
      for (const idea of ['scarfForPriya', 'scarfForPriya', 'puzzleForRuth'] as const) {
        ctx.signal({ eventId: f.eventId, ideaId: f.ideas[idea].id, kind: 'group_reordered', idea: factsFor(f, idea), actorId: f.people.alex.id })
      }
    })
    // scarf: everyone but Priya (6); puzzle: everyone but Ruth (6)
    expect(sent).toHaveLength(12)
  })

  it('a failing signaler does not fail the mutation', async () => {
    const f = await christmasFixture()
    await withLogins(f)
    setSignalerForTest(async () => {
      throw new Error('realtime down')
    })
    await expect(
      mutate(async (ctx) => {
        ctx.signal({ eventId: f.eventId, kind: 'event_changed', idea: null, actorId: f.people.alex.id })
        return 7
      }),
    ).resolves.toBe(7)
    expect(errors).toHaveBeenCalled()
  })

  it('fails closed when idea facts are missing for a kind that can be hidden', async () => {
    const f = await christmasFixture()
    await withLogins(f)
    await mutate(async (ctx) =>
      ctx.signal({ eventId: f.eventId, ideaId: f.ideas.scarfForPriya.id, kind: 'deleted', idea: null, actorId: f.people.alex.id } as never),
    )
    expect(sent).toHaveLength(0)
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('no idea facts'))
  })

  it('a hidden kind with the recipient as actor never reaches the recipient, but their own idea does', async () => {
    const f = await christmasFixture()
    const auth = await withLogins(f)
    // Priya comments on someone else's idea for herself: hidden from her, so no signal to her.
    await mutate(async (ctx) =>
      ctx.signal({ eventId: f.eventId, ideaId: f.ideas.scarfForPriya.id, kind: 'comment_added', idea: factsFor(f, 'scarfForPriya'), actorId: f.people.priya.id }),
    )
    expect(sent.length).toBe(6)
    expect(sent.map((m) => m.topic)).not.toContain(`user:${auth.priya}`)
    // Her own note on her own idea is visible to her, so she is signaled (another tab).
    sent.length = 0
    await mutate(async (ctx) =>
      ctx.signal({ eventId: f.eventId, ideaId: f.ideas.bootsForPriya.id, kind: 'comment_added', idea: factsFor(f, 'bootsForPriya'), actorId: f.people.priya.id }),
    )
    expect(sent.map((m) => m.topic)).toContain(`user:${auth.priya}`)
    // Someone else commenting on her own idea is hidden from her.
    sent.length = 0
    await mutate(async (ctx) =>
      ctx.signal({ eventId: f.eventId, ideaId: f.ideas.bootsForPriya.id, kind: 'comment_added', idea: factsFor(f, 'bootsForPriya'), actorId: f.people.alex.id }),
    )
    expect(sent.map((m) => m.topic)).not.toContain(`user:${auth.priya}`)
  })

  it('delivers over the real Broadcast REST API to a subscribed user on their private channel', async () => {
    const f = await christmasFixture()
    const email = `rt-${randomUUID().slice(0, 8)}@example.test`
    const admin = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY, { realtime: { transport: ws as never } })
    const { data: created, error } = await admin.auth.admin.createUser({ email, email_confirm: true })
    expect(error).toBeNull()
    const authId = created.user!.id
    await sql`update people set auth_user_id = ${authId} where id = ${f.people.sam.id}`

    setSignalerForTest() // the real sender
    const client = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, { realtime: { transport: ws as never } })
    try {
      // Email-and-password sign-in is off at Supabase; the app signs people in by one-time link.
      const link = await admin.auth.admin.generateLink({ type: 'magiclink', email })
      const { error: signInError } = await client.auth.verifyOtp({ token_hash: link.data.properties!.hashed_token, type: 'email' })
      expect(signInError).toBeNull()
      await client.realtime.setAuth()
      const received = new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no broadcast received')), 8000)
        const channel = client.channel(`user:${authId}`, { config: { private: true } })
        channel
          .on('broadcast', { event: 'changed' }, (msg) => {
            clearTimeout(timer)
            resolve(msg.payload)
          })
          .subscribe((status, err) => {
            if (status === 'SUBSCRIBED') {
              void mutate(async (ctx) =>
                ctx.signal({ eventId: f.eventId, ideaId: f.ideas.puzzleForRuth.id, kind: 'group_reordered', idea: factsFor(f, 'puzzleForRuth'), actorId: f.people.alex.id }),
              )
            } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
              clearTimeout(timer)
              reject(err ?? new Error(status))
            }
          })
      })
      expect(await received).toStrictEqual({ eventId: f.eventId, ideaId: f.ideas.puzzleForRuth.id })
    } finally {
      await client.removeAllChannels()
      await admin.auth.admin.deleteUser(authId)
    }
  })
})

describe('flushOutbox', () => {
  it('drops a comment email whose recipient can no longer see the idea, and sends to those who can', async () => {
    const f = await christmasFixture()
    const queue = (personId: string, key: string) =>
      mutate((ctx) =>
        ctx.queueEmail({ personId, kind: 'comment', dedupeKey: key, payload: { ideaId: f.ideas.bootsForPriya.id, commentId: f.ideas.bootsForPriya.commentIds[1] } }),
      )
    await queue(f.people.alex.id, 'c:alex')
    await queue(f.people.priya.id, 'c:priya') // the recipient, who must never see these comments
    await sql`update event_members set participates = false where event_id = ${f.eventId} and person_id = ${f.people.sam.id}`
    await queue(f.people.sam.id, 'c:sam') // left the event since queuing

    const result = await flushOutbox(50, new Date())
    expect(result).toMatchObject({ sent: 1, dropped: 2, failed: 0 })
    expect((await readTestMail()).map((m) => m.to)).toEqual([f.people.alex.email])
    expect((await outboxRow('c:alex')).sent_at).not.toBeNull()
    for (const k of ['c:priya', 'c:sam']) {
      const row = await outboxRow(k)
      expect(row.dropped_at).not.toBeNull()
      expect(row.sent_at).toBeNull()
    }
    // A dropped row isn't picked up again.
    expect(await flushOutbox(50, new Date())).toMatchObject({ sent: 0, dropped: 0, failed: 0 })
  })

  it('drops a comment email whose idea was deleted, and a change_of_mind the same way', async () => {
    const f = await christmasFixture()
    await mutate(async (ctx) => {
      await ctx.queueEmail({ personId: f.people.alex.id, kind: 'comment', dedupeKey: 'd:1', payload: { ideaId: randomUUID() } })
      await ctx.queueEmail({ personId: f.people.alex.id, kind: 'change_of_mind', dedupeKey: 'd:2', payload: { ideaId: f.ideas.scarfForPriya.id } })
    })
    expect(await flushOutbox(50, new Date())).toMatchObject({ sent: 1, dropped: 1 })
  })

  it('drops mail for a person with no email', async () => {
    const f = await christmasFixture()
    await mutate((ctx) => ctx.queueEmail({ personId: f.people.zoe.id, kind: 'sign_in', dedupeKey: 'n:1', payload: {} }))
    expect(await flushOutbox(50, new Date())).toMatchObject({ sent: 0, dropped: 1 })
    expect((await outboxRow('n:1')).dropped_at).not.toBeNull()
  })

  it('concurrent flushes send each email once', async () => {
    const f = await christmasFixture()
    await mutate(async (ctx) => {
      for (let i = 0; i < 6; i++) {
        await ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: `x:${i}`, payload: {} })
      }
    })
    const now = new Date()
    await Promise.all([flushOutbox(10, now), flushOutbox(10, now), flushOutbox(10, now)])
    expect(await readTestMail()).toHaveLength(6)
  })

  it('spreads attempts over at least 24 hours, and a 5-minute cron can\'t use them up sooner', async () => {
    const f = await christmasFixture()
    const tried: Date[] = []
    let at = new Date('2082-01-01T00:00:00Z')
    setMailerForTest(async () => {
      tried.push(at)
      throw new Error('429')
    })
    await mutate((ctx) => ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: 'r:span', payload: {} }))
    const { id } = await outboxRow('r:span')
    // Every 5 minutes for 2 days.
    for (let tick = 0; tick < 2 * 24 * 12; tick++) {
      await flushOutbox(10, at, { ids: [id] })
      at = new Date(at.getTime() + 5 * 60_000)
    }
    expect(tried).toHaveLength(MAX_ATTEMPTS)
    const hours = (tried.at(-1)!.getTime() - tried[0].getTime()) / 3_600_000
    expect(hours).toBeGreaterThanOrEqual(24)
    // Early attempts stay close together, so a blip costs little.
    expect(tried[1].getTime() - tried[0].getTime()).toBeLessThanOrEqual(15 * 60_000)
    const row = await outboxRow('r:span')
    expect(row.attempts).toBe(MAX_ATTEMPTS)
    expect(row.sent_at).toBeNull()
  }, 60_000)

  it('sends on a later attempt once the provider is back', async () => {
    const f = await christmasFixture()
    let up = false
    const t0 = new Date('2082-01-01T00:00:00Z')
    setMailerForTest(async () => {
      if (!up) throw new Error('down')
      return { id: randomUUID() }
    })
    await mutate((ctx) => ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: 'r:back', payload: {} }))
    const { id } = await outboxRow('r:back')
    await flushOutbox(10, t0, { ids: [id] })
    up = true
    // Not yet due: the row waits, even with the provider back.
    await flushOutbox(10, new Date(t0.getTime() + 60_000), { ids: [id] })
    expect((await outboxRow('r:back')).attempts).toBe(1)
    await flushOutbox(10, new Date(t0.getTime() + 3_600_000), { ids: [id] })
    expect((await outboxRow('r:back')).sent_at).not.toBeNull()
  })

  it('stops retrying after the maximum attempts, and does not drop on failure', async () => {
    const f = await christmasFixture()
    setMailerForTest(async () => {
      throw new Error('down')
    })
    await mutate((ctx) => ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: 'r:1', payload: {} }))
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) await flushOutbox(10, afterBackoff(i))
    const row = await outboxRow('r:1')
    expect(row.attempts).toBe(MAX_ATTEMPTS)
    expect(row.dropped_at).toBeNull()
    expect(row.sent_at).toBeNull()
  })

  it('a later flush sends a row that failed earlier', async () => {
    const f = await christmasFixture()
    setMailerForTest(async () => {
      throw new Error('down')
    })
    await mutate((ctx) => ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: 'r:2', payload: {}, sendNow: true }))
    setMailerForTest(null)
    expect(await flushOutbox(10, new Date(Date.now() + 3_600_000))).toMatchObject({ sent: 1 })
    expect((await outboxRow('r:2')).sent_at).not.toBeNull()
  })

  it('drops when the recipient is no longer active, and when a change_of_mind goes to the recipient', async () => {
    const f = await christmasFixture()
    await mutate(async (ctx) => {
      await ctx.queueEmail({ personId: f.people.alex.id, kind: 'comment', dedupeKey: 'v:1', payload: { ideaId: f.ideas.scarfForPriya.id, commentId: f.ideas.scarfForPriya.commentIds[0] } })
      await ctx.queueEmail({ personId: f.people.priya.id, kind: 'change_of_mind', dedupeKey: 'v:2', payload: { ideaId: f.ideas.bootsForPriya.id } })
    })
    await sql`update event_members set gets_gifts = false where event_id = ${f.eventId} and person_id = ${f.people.priya.id}`
    expect(await flushOutbox(50, new Date())).toMatchObject({ sent: 0, dropped: 2 })
    expect(await readTestMail()).toHaveLength(0)
  })
})

describe('outbox leases and sending', () => {
  const queueOne = async (key: string) => {
    const f = await christmasFixture()
    await mutate((ctx) => ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: key, payload: {} }))
    return f
  }
  const lease = (key: string, ageMs: number, now: Date, attempts = 0) =>
    sql`update email_outbox set claimed_at = ${new Date(now.getTime() - ageMs)}, attempts = ${attempts} where dedupe_key = ${key}`

  it('skips a row whose lease is still live', async () => {
    await queueOne('l:live')
    const now = new Date()
    await lease('l:live', 60_000, now)
    expect(await flushOutbox(10, now)).toMatchObject({ sent: 0 })
    expect(await readTestMail()).toHaveLength(0)
  })

  it('retries a row whose lease expired', async () => {
    await queueOne('l:old')
    const now = new Date()
    await lease('l:old', 3 * 60_000, now)
    expect(await flushOutbox(10, now)).toMatchObject({ sent: 1 })
    expect((await outboxRow('l:old')).sent_at).not.toBeNull()
  })

  it('recovers a row whose worker died after claiming it', async () => {
    await queueOne('l:dead')
    const claimedAt = new Date()
    await lease('l:dead', 0, claimedAt, 1) // claimed, attempt counted, then the process died
    expect(await flushOutbox(10, new Date(claimedAt.getTime() + 60_000))).toMatchObject({ sent: 0 })
    expect(await flushOutbox(10, new Date(claimedAt.getTime() + 3 * 60_000))).toMatchObject({ sent: 1 })
    const row = await outboxRow('l:dead')
    expect(row.attempts).toBe(2)
    expect(row.claimed_at).toBeNull()
  })

  it('a stale worker cannot mark sent or clear another worker\'s lease', async () => {
    await queueOne('l:fence')
    const other = new Date('2030-01-01T00:00:00Z')
    setMailerForTest(async () => {
      await sql`update email_outbox set claimed_at = ${other} where dedupe_key = 'l:fence'`
      return { id: 'x' }
    })
    await flushOutbox(10, new Date())
    const row = await outboxRow('l:fence')
    expect(row.sent_at).toBeNull()
    expect(row.claimed_at).toEqual(other)
  })

  it('passes the dedupe key as the idempotency key', async () => {
    await queueOne('l:idem')
    let key: string | undefined
    setMailerForTest(async (m) => {
      key = m.idempotencyKey
      return { id: 'x' }
    })
    await flushOutbox(10, new Date())
    expect(key).toBe('l:idem')
  })

  it('keeps the lease when a send times out, so the retry waits for it to expire', async () => {
    await queueOne('l:timeout')
    setMailerForTest(() => new Promise(() => {}))
    const now = new Date()
    expect(await flushOutbox(10, now, { sendTimeoutMs: 30 })).toMatchObject({ sent: 0, failed: 1 })
    const row = await outboxRow('l:timeout')
    expect(row.attempts).toBe(1)
    expect(row.claimed_at).not.toBeNull()
    setMailerForTest(null)
    expect(await flushOutbox(10, now)).toMatchObject({ sent: 0 })
    // The lease has gone by now, but the wait after an attempt is longer.
    expect(await flushOutbox(10, new Date(now.getTime() + 3 * 60_000))).toMatchObject({ sent: 0 })
    expect(await flushOutbox(10, new Date(now.getTime() + 6 * 60_000))).toMatchObject({ sent: 1 })
  })

  it('starts no send after the deadline and gives the rows back without counting an attempt', async () => {
    await queueOne('l:deadline')
    expect(await flushOutbox(10, new Date(), { deadline: Date.now() - 1 })).toMatchObject({ sent: 0 })
    const row = await outboxRow('l:deadline')
    expect(row.attempts).toBe(0)
    expect(row.claimed_at).toBeNull()
    expect(await flushOutbox(10, new Date())).toMatchObject({ sent: 1 })
  })

  it('counts an attempt only for rows whose send started', async () => {
    const f = await queueOne('l:a')
    await mutate((ctx) => ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: 'l:b', payload: {} }))
    setMailerForTest(async () => {
      await new Promise((r) => setTimeout(r, 80))
      return { id: 'x' }
    })
    // The deadline passes during the first send, so the second never starts.
    expect(await flushOutbox(10, new Date(), { deadline: Date.now() + 40 })).toMatchObject({ sent: 1 })
    const rows = await sql`select dedupe_key, attempts, claimed_at from email_outbox where dedupe_key in ('l:a','l:b') order by dedupe_key`
    expect(rows.map((r) => [r.attempts, r.claimed_at])).toEqual([[1, null], [0, null]])
  })

  it('logs when a row reaches the attempt cap', async () => {
    await queueOne('l:cap')
    setMailerForTest(async () => {
      throw new Error('down')
    })
    for (let i = 0; i < MAX_ATTEMPTS; i++) await flushOutbox(10, afterBackoff(i))
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('giving up'), expect.anything())
  })
})

describe('test mail directory', () => {
  it('refuses to touch the working directory when MAIL_FILE_DIR is empty', async () => {
    const saved = env.MAIL_FILE_DIR
    env.MAIL_FILE_DIR = ''
    try {
      await expect(clearTestMail()).rejects.toThrow('MAIL_FILE_DIR')
      await expect(readTestMail()).rejects.toThrow('MAIL_FILE_DIR')
    } finally {
      env.MAIL_FILE_DIR = saved
    }
  })

  it('never shows a reader a message that is still being written', async () => {
    await clearTestMail()
    const html = 'x'.repeat(2_000_000)
    const sends = Array.from({ length: 20 }, (_, i) =>
      mailer.send({ to: `r${i}@example.test`, from: 'f@example.test', subject: `s${i}`, html, text: 'hi' }),
    )
    let sending = true
    const done = Promise.all(sends).finally(() => (sending = false))
    // Read over and over while the sends are in flight; a half-written file fails JSON.parse.
    while (sending) await readTestMail()
    await done
    const mail = await readTestMail()
    expect(mail).toHaveLength(20)
    expect(mail.every((m) => m.html === html)).toBe(true)
    await clearTestMail()
  })

  it('lets a send that a clear catches mid-write succeed', async () => {
    const html = 'x'.repeat(2_000_000)
    const sends = Array.from({ length: 20 }, (_, i) =>
      mailer.send({ to: `c${i}@example.test`, from: 'f@example.test', subject: `s${i}`, html, text: 'hi' }),
    )
    let sending = true
    const done = Promise.allSettled(sends).finally(() => (sending = false))
    while (sending) await clearTestMail()
    expect((await done).filter((r) => r.status === 'rejected')).toEqual([])
    await clearTestMail()
  })
})
