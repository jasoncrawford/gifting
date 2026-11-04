import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import ws from 'ws'
import { sql } from '../../server/db.js'
import { env } from '../../server/env.js'
import { clearTestMail, readTestMail, setMailerForTest } from '../../server/email/mailer.js'
import { flushOutbox, MAX_ATTEMPTS } from '../../server/email/outbox.js'
import { mutate } from '../../server/mutate.js'
import { setSignalerForTest, type SignalMessage } from '../../server/realtime/signal.js'
import type { IdeaFacts } from '../../server/policy/visibility.js'
import { christmasFixture, type FixturePerson } from './helpers/fixtures.js'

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

const outboxRow = async (dedupeKey: string) =>
  (await sql`select * from email_outbox where dedupe_key = ${dedupeKey}`)[0]

let sent: SignalMessage[]
beforeEach(async () => {
  sent = []
  setSignalerForTest(async (m) => void sent.push(...m))
  setMailerForTest(null)
  await clearTestMail()
  await sql`delete from email_outbox`
})
afterEach(() => {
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
  })

  it('returns within the cap when a send hangs, leaving the email for the cron', async () => {
    const f = await christmasFixture()
    const key = `t:${randomUUID()}`
    setMailerForTest(() => new Promise(() => {}))
    const started = Date.now()
    await mutate((ctx) =>
      ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: key, payload: {}, sendNow: true }),
    )
    expect(Date.now() - started).toBeLessThan(3500)
    expect((await outboxRow(key)).sent_at).toBeNull()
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
  })

  it('delivers over the real Broadcast REST API to a subscribed user on their private channel', async () => {
    const f = await christmasFixture()
    const email = `rt-${randomUUID().slice(0, 8)}@example.test`
    const password = randomUUID()
    const admin = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY, { realtime: { transport: ws as never } })
    const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
    expect(error).toBeNull()
    const authId = created.user!.id
    await sql`update people set auth_user_id = ${authId} where id = ${f.people.sam.id}`

    setSignalerForTest() // the real sender
    const client = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, { realtime: { transport: ws as never } })
    try {
      const { error: signInError } = await client.auth.signInWithPassword({ email, password })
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
        ctx.queueEmail({ personId, kind: 'comment', dedupeKey: key, payload: { ideaId: f.ideas.bootsForPriya.id } }),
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

  it('stops retrying after the maximum attempts, and does not drop on failure', async () => {
    const f = await christmasFixture()
    setMailerForTest(async () => {
      throw new Error('down')
    })
    await mutate((ctx) => ctx.queueEmail({ personId: f.people.alex.id, kind: 'sign_in', dedupeKey: 'r:1', payload: {} }))
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) await flushOutbox(10, new Date())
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
    expect(await flushOutbox(10, new Date())).toMatchObject({ sent: 1 })
    expect((await outboxRow('r:2')).sent_at).not.toBeNull()
  })
})
