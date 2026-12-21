import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { setClockForTest } from '../../server/clock.js'
import { sql } from '../../server/db.js'
import { setMailerForTest } from '../../server/email/mailer.js'
import { Idea } from '../../server/models/idea.js'
import { flushOutbox } from '../../server/email/outbox.js'
import { removeObjects } from '../../server/storage.js'
import { setSignalerForTest, type SignalMessage } from '../../server/realtime/signal.js'
import { service } from '../../server/supabase.js'
import { bearer, tokenFor } from './helpers/auth.js'
import { birthdayFixture, christmasFixture, type Fixture, type FixturePerson } from './helpers/fixtures.js'

afterEach(() => {
  setMailerForTest(null)
  setSignalerForTest()
  vi.restoreAllMocks()
})

type Any = Fixture<string, string>

async function call(token: string | null, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? bearer(token) : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  await backgroundSettled()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, text, json, headers: [...res.headers.entries()].sort() }
}

async function tokens(f: Any): Promise<Record<string, string>> {
  const withEmail = (Object.entries(f.people) as [string, FixturePerson][]).filter(([, p]) => p.email)
  return Object.fromEntries(await Promise.all(withEmail.map(async ([key, p]) => [key, await tokenFor(p)])))
}

const view = (f: Any, token: string) => call(token, 'GET', `/occurrences/${f.occurrenceId}/view`)
const decide = (token: string | null, id: string, body: unknown) => call(token, 'PUT', `/ideas/${id}/decision`, body)
const withdraw = (token: string | null, id: string) => call(token, 'POST', `/ideas/${id}/withdraw`)
const restore = (token: string | null, id: string) => call(token, 'POST', `/ideas/${id}/restore`)
const remove = (token: string | null, id: string) => call(token, 'DELETE', `/ideas/${id}`)
const addIdea = (f: Any, token: string, recipientId: string, title: string) =>
  call(token, 'POST', `/occurrences/${f.occurrenceId}/ideas`, { recipientId, title })

const outbox = (kind: string, ideaId: string) =>
  sql`select o.person_id, o.dedupe_key, o.payload, o.sent_at from email_outbox o
      where o.kind = ${kind} and (o.payload->>'ideaId' = ${ideaId} or o.dedupe_key like ${`%:${ideaId}:%`})
      order by o.dedupe_key`
const topicOf = async (id: string) => `user:${(await sql`select auth_user_id from people where id = ${id}`)[0].auth_user_id}`
const capture = () => {
  const sent: SignalMessage[] = []
  setSignalerForTest(async (m) => void sent.push(...m))
  return sent
}
const ids = (f: Any, ...keys: string[]) => keys.map((k) => f.people[k].id).sort()

describe('decisions', () => {
  it('give the recipient the standard 404 for every idea, byte-identical with an unknown id', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const unknown = await decide(t.priya, randomUUID(), { decision: 'yes', giverIds: [] })
    expect(unknown.status).toBe(404)
    for (const idea of [f.ideas.bootsForPriya, f.ideas.scarfForPriya]) {
      for (const body of [{ decision: 'yes', giverIds: [f.people.sam.id] }, 'junk', {}]) {
        const res = await decide(t.priya, idea.id, body)
        expect({ ...res, text: res.text }).toEqual(unknown)
      }
    }
    expect((await sql`select decision from ideas where id = ${f.ideas.bootsForPriya.id}`)[0].decision).toBe('yes')
    expect((await decide(null, f.ideas.bootsForPriya.id, {})).status).toBe(401)
  })

  it('records who decided, replaces givers, and clears them when moving away from yes', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.dollhouseForZoe.id
    const sent = capture()
    const at = new Date()

    let res = await decide(t.sam, id, { decision: 'yes', giverIds: [f.people.alex.id, f.people.dana.id] })
    expect(res.status).toBe(200)
    const row = (await sql`select decision, decided_by, decided_at from ideas where id = ${id}`)[0]
    expect(row.decision).toBe('yes')
    expect(row.decided_by).toBe(f.people.sam.id)
    expect(row.decided_at.getTime()).toBeGreaterThanOrEqual(at.getTime() - 1000)
    const givers = async () => (await sql`select person_id from idea_givers where idea_id = ${id}`).map((r) => r.person_id).sort()
    expect(await givers()).toEqual(ids(f, 'alex', 'dana'))

    // Last write wins, and the giver list is replaced.
    res = await decide(t.alex, id, { decision: 'yes', giverIds: [f.people.ruth.id] })
    expect(res.status).toBe(200)
    expect(await givers()).toEqual(ids(f, 'ruth'))
    expect((await sql`select decided_by from ideas where id = ${id}`)[0].decided_by).toBe(f.people.alex.id)

    res = await decide(t.alex, id, { decision: 'no' })
    expect(res.status).toBe(200)
    expect(await givers()).toEqual([])
    res = await decide(t.alex, id, { decision: 'yes' })
    expect(res.status).toBe(200)
    expect(await givers()).toEqual([])
    await decide(t.alex, id, { decision: 'considering', giverIds: [] })
    expect((await sql`select decision from ideas where id = ${id}`)[0].decision).toBe('considering')

    const logged = await sql`select actor_id, details from activity_log where idea_id = ${id} and kind = 'decided' order by created_at, id`
    expect(logged).toHaveLength(5)
    expect(logged[0].actor_id).toBe(f.people.sam.id)
    expect(logged[0].details).toEqual({ decision: 'yes', giverIds: [f.people.alex.id, f.people.dana.id] })
    expect(logged[2].details).toEqual({ decision: 'no', giverIds: [] })
    // Digest only: no email goes out for a decision.
    expect(await sql`select 1 from email_outbox where payload::text like ${`%${id}%`}`).toHaveLength(0)
    // The signal is contentless and never reaches the recipient, who is Zoe (no login) here.
    expect(sent.length).toBeGreaterThan(0)
    for (const m of sent) expect(Object.keys(m.payload).sort()).toEqual(['eventId', 'ideaId'])
  })

  it('ignores a choice from a page that has since sent a later one, answering it as saved', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.dollhouseForZoe.id
    const page = randomUUID()
    const state = async () => (await sql`select decision from ideas where id = ${id}`)[0].decision
    const logged = async () => (await sql`select 1 from activity_log where idea_id = ${id} and kind = 'decided'`).length
    const sent = capture()

    // The page's second choice, sent as it went away, arrives before its first.
    expect((await decide(t.sam, id, { decision: 'no', page, seq: 2 })).status).toBe(200)
    expect(await state()).toBe('no')
    const signals = sent.length
    const late = await decide(t.sam, id, { decision: 'yes', giverIds: [f.people.alex.id], page, seq: 1 })
    expect(late.status).toBe(200)
    expect(await state()).toBe('no')
    // The same choice again (the page came back and sent it its usual way) changes nothing either.
    expect((await decide(t.sam, id, { decision: 'no', page, seq: 2 })).status).toBe(200)
    expect(await logged()).toBe(1)
    expect(sent.length).toBe(signals)

    // A later choice from that page, another page's, or a request that doesn't say, all count.
    expect((await decide(t.sam, id, { decision: 'considering', page, seq: 3 })).status).toBe(200)
    expect(await state()).toBe('considering')
    expect((await decide(t.alex, id, { decision: 'yes', page: randomUUID(), seq: 1 })).status).toBe(200)
    expect(await state()).toBe('yes')
    expect((await decide(t.sam, id, { decision: 'no' })).status).toBe(200)
    expect(await state()).toBe('no')
    expect(await logged()).toBe(4)
  })

  it('rejects a malformed page or count with 400', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.dollhouseForZoe.id
    for (const extra of [{ page: 'nope', seq: 1 }, { page: randomUUID(), seq: 0 }, { page: randomUUID(), seq: 1.5 },
      { page: randomUUID() }, { seq: 1 }, { page: randomUUID(), seq: '1' }]) {
      expect((await decide(t.sam, id, { decision: 'no', ...extra })).status).toBe(400)
    }
    expect((await sql`select decision from ideas where id = ${id}`)[0].decision).toBe('considering')
  })

  it('rejects bad givers and bodies with 400 and changes nothing', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.scarfForPriya.id
    const before = (await sql`select decision, decided_by from ideas where id = ${id}`)[0]
    const bad: unknown[] = [
      { decision: 'yes', giverIds: [f.people.priya.id] }, // the recipient
      { decision: 'yes', giverIds: [f.people.zoe.id] }, // not a participant
      { decision: 'yes', giverIds: [randomUUID()] },
      { decision: 'yes', giverIds: ['nope'] },
      { decision: 'yes', giverIds: 'alex' },
      { decision: 'no', giverIds: [f.people.alex.id] },
      { decision: 'considering', giverIds: [f.people.alex.id] },
      { decision: 'maybe', giverIds: [] },
      { giverIds: [] },
      [],
    ]
    for (const body of bad) expect((await decide(t.sam, id, body)).status, JSON.stringify(body)).toBe(400)
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.walt.id}`
    expect((await decide(t.sam, id, { decision: 'yes', giverIds: [f.people.walt.id] })).status).toBe(400)
    expect((await sql`select decision, decided_by from ideas where id = ${id}`)[0]).toEqual(before)
    expect(await sql`select 1 from activity_log where idea_id = ${id} and kind = 'decided'`).toHaveLength(0)
  })
})

describe('change of mind', () => {
  it('is the recipient only: a non-recipient gets 403, and the recipient gets 404 on ideas hidden from them', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const own = f.ideas.bootsForPriya.id
    expect((await withdraw(t.sam, own)).status).toBe(403)
    expect((await restore(t.sam, own)).status).toBe(403)
    const unknown = await withdraw(t.priya, randomUUID())
    expect(await withdraw(t.priya, f.ideas.scarfForPriya.id)).toEqual(unknown)
    expect(await restore(t.priya, f.ideas.scarfForPriya.id)).toEqual(unknown)
    expect((await withdraw(null, own)).status).toBe(401)
    expect((await sql`select withdrawn_at from ideas where id = ${own}`)[0].withdrawn_at).toBeNull()
  })

  it('keeps the decision and thread, logs it, and emails subscribers and givers once, never the recipient', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.bootsForPriya.id // subscribers: alex; giver: sam; priya's own idea
    const sent = capture()
    await sql`insert into idea_subscriptions (idea_id, person_id, state) values (${id}, ${f.people.sam.id}, 'on'), (${id}, ${f.people.dana.id}, 'off')`

    const res = await withdraw(t.priya, id)
    expect(res.status).toBe(200)
    const row = (await sql`select withdrawn_at, decision from ideas where id = ${id}`)[0]
    expect(row.withdrawn_at).not.toBeNull()
    expect(row.decision).toBe('yes')
    expect(await sql`select 1 from comments where idea_id = ${id}`).toHaveLength(3)
    expect(await sql`select 1 from idea_givers where idea_id = ${id}`).toHaveLength(1)

    const [activity] = await sql`select id, actor_id, details from activity_log where idea_id = ${id} and kind = 'withdrawn'`
    expect(activity.actor_id).toBe(f.people.priya.id)
    const mail = await outbox('change_of_mind', id)
    expect(mail.map((m) => m.person_id).sort()).toEqual(ids(f, 'alex', 'sam'))
    for (const m of mail) {
      expect(m.dedupe_key).toBe(`change_of_mind:${activity.id}:${m.person_id}`)
      expect(m.payload).toEqual({ ideaId: id, activityId: activity.id, restored: false })
      expect(m.sent_at).not.toBeNull() // immediate
    }
    expect(sent.length).toBeGreaterThan(0)
    for (const m of sent) expect(Object.keys(m.payload).sort()).toEqual(['eventId', 'ideaId'])

    // Withdrawing again changes nothing: no row, no mail, no signal.
    sent.length = 0
    expect((await withdraw(t.priya, id)).status).toBe(200)
    expect(await sql`select 1 from activity_log where idea_id = ${id} and kind = 'withdrawn'`).toHaveLength(1)
    expect(await outbox('change_of_mind', id)).toHaveLength(2)
    expect(sent).toHaveLength(0)

    // Restore clears it and notifies the same people.
    expect((await restore(t.priya, id)).status).toBe(200)
    expect((await sql`select withdrawn_at from ideas where id = ${id}`)[0].withdrawn_at).toBeNull()
    const [back] = await sql`select id from activity_log where idea_id = ${id} and kind = 'restored'`
    const mail2 = (await outbox('change_of_mind', id)).filter((m) => m.payload.restored === true)
    expect(mail2.map((m) => m.person_id).sort()).toEqual(ids(f, 'alex', 'sam'))
    expect(mail2.every((m) => m.dedupe_key === `change_of_mind:${back.id}:${m.person_id}`)).toBe(true)
    expect(sent.length).toBeGreaterThan(0)

    sent.length = 0
    expect((await restore(t.priya, id)).status).toBe(200)
    expect(await sql`select 1 from activity_log where idea_id = ${id} and kind = 'restored'`).toHaveLength(1)
    expect(await outbox('change_of_mind', id)).toHaveLength(4)
    expect(sent).toHaveLength(0)
  })

  it('does not email a giver who is no longer a participant, and withdraw by the recipient on a group-visible own idea is not emailed to them', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.bootsForPriya.id
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.sam.id}`
    await withdraw(t.priya, id)
    expect((await outbox('change_of_mind', id)).map((m) => m.person_id)).toEqual([f.people.alex.id])
  })

  it('changes only the withdrawn flag in the recipient view, and shows others the tag', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.bootsForPriya.id
    const before = (await view(f, t.priya)).json
    const othersBefore = (await view(f, t.sam)).json

    // A decision changes nothing the recipient can see, byte for byte.
    const beforeText = (await view(f, t.priya)).text
    await decide(t.sam, id, { decision: 'no' })
    expect((await view(f, t.priya)).text).toBe(beforeText)
    await decide(t.sam, id, { decision: 'yes', giverIds: [f.people.dana.id] })
    expect((await view(f, t.priya)).text).toBe(beforeText)

    await withdraw(t.priya, id)
    const after = (await view(f, t.priya)).json
    const flip = JSON.parse(JSON.stringify(before))
    flip.wishList.find((i: any) => i.id === id).withdrawn = true
    // The withdrawn idea sinks below the others in her list.
    flip.wishList.sort((a: any, b: any) => Number(a.withdrawn) - Number(b.withdrawn))
    expect(after).toEqual(flip)
    const mine = after.wishList.find((i: any) => i.id === id)
    expect(Object.keys(mine).sort()).toEqual(['id', 'title', 'withdrawn'])

    const seen = (await view(f, t.sam)).json
    const card = seen.recipients.find((r: any) => r.person.id === f.people.priya.id)
    const idea = card.ideas.find((i: any) => i.id === id)
    expect(idea.withdrawn).toBe(true)
    expect(idea.sunk).toBe(true)
    expect(idea.decision).toBe('yes')
    expect(othersBefore.recipients.find((r: any) => r.person.id === f.people.priya.id).ideas.find((i: any) => i.id === id).withdrawn).toBe(false)

    await restore(t.priya, id)
    expect((await view(f, t.priya)).json).toEqual(before)
  })
})

describe('change of mind mail limit', () => {
  const HOUR = 3_600_000
  const mailTo = async (id: string, personId: string) =>
    (await outbox('change_of_mind', id)).filter((m) => m.person_id === personId).length

  afterEach(() => setClockForTest())

  it('sends each person at most 5 per idea per hour; past that the idea still changes, with the same answer and signal', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.bootsForPriya.id // subscriber: alex; giver: sam
    const sent = capture()
    const answers = []
    for (let i = 0; i < 8; i++) {
      answers.push(await (i % 2 === 0 ? withdraw(t.priya, id) : restore(t.priya, id)))
      const withdrawn = (await sql`select withdrawn_at from ideas where id = ${id}`)[0].withdrawn_at !== null
      expect(withdrawn).toBe(i % 2 === 0)
    }
    expect(await mailTo(id, f.people.alex.id)).toBe(5)
    expect(await mailTo(id, f.people.sam.id)).toBe(5)
    for (const a of answers) expect({ status: a.status, text: a.text }).toEqual({ status: 200, text: answers[0].text })
    expect(await sql`select 1 from activity_log where idea_id = ${id} and kind in ('withdrawn', 'restored')`).toHaveLength(8)
    // Group members still hear about every change live.
    const topic = await topicOf(f.people.alex.id)
    expect(sent.filter((m) => m.topic === topic)).toHaveLength(8)
  })

  it('counts per person and per idea, and starts again after an hour', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.bootsForPriya.id
    const start = new Date()
    setClockForTest(() => start)
    for (let i = 0; i < 6; i++) await (i % 2 === 0 ? withdraw(t.priya, id) : restore(t.priya, id))
    expect(await mailTo(id, f.people.alex.id)).toBe(5)

    // Someone who joins the audience now has their own count, and the others stay limited.
    await sql`insert into idea_subscriptions (idea_id, person_id, state) values (${id}, ${f.people.dana.id}, 'on')`
    await withdraw(t.priya, id)
    expect(await mailTo(id, f.people.dana.id)).toBe(1)
    expect(await mailTo(id, f.people.alex.id)).toBe(5)

    // Another idea isn't affected.
    const other = (await addIdea(f, t.priya, f.people.priya.id, 'Tea set')).json.id as string
    await sql`insert into idea_subscriptions (idea_id, person_id, state) values (${other}, ${f.people.alex.id}, 'on')`
    await withdraw(t.priya, other)
    expect(await mailTo(other, f.people.alex.id)).toBe(1)

    setClockForTest(() => new Date(start.getTime() + HOUR + 1000))
    await restore(t.priya, id)
    expect(await mailTo(id, f.people.alex.id)).toBe(6)
  })
})

// Runs DDL, retrying if Postgres picks it as a deadlock victim. Every DDL commit here also fires
// Supabase's event triggers (PostgREST's `NOTIFY pgrst`, pg_graphql's schema version), which take
// database-wide locks shared with the other workers, so a deadlock can come from outside this
// worker's schema. The victim's transaction rolls back whole, so trying again is safe.
async function ddl(text: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      await sql.unsafe(text)
      return
    } catch (err) {
      if ((err as { code?: string }).code !== '40P01' || attempt >= 5) throw err
      await new Promise((r) => setTimeout(r, 50 * attempt + Math.random() * 100))
    }
  }
}

describe('recipient-count timing', () => {
  // Records the rows of each insert statement on the outbox, whatever happens to the rows afterwards.
  beforeAll(async () => {
    await ddl(`
      create table outbox_statements (kind text, n int);
      create function record_outbox_statement() returns trigger language plpgsql as $$
        begin
          insert into outbox_statements select kind, count(*) from new_rows group by kind;
          return null;
        end $$;
      create trigger record_outbox_statement after insert on email_outbox
        referencing new table as new_rows for each statement execute function record_outbox_statement();`)
  })
  afterAll(async () => {
    await ddl(`
      drop trigger record_outbox_statement on email_outbox;
      drop function record_outbox_statement();
      drop table outbox_statements;`)
  })
  beforeEach(() => sql`delete from outbox_statements`.then(() => undefined))
  const statements = async (kind: string) =>
    (await sql`select n from outbox_statements where kind = ${kind}`).map((r) => r.n)

  it('queues all of a change of mind in one statement', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.bootsForPriya.id
    await sql`insert into idea_subscriptions (idea_id, person_id, state) values (${id}, ${f.people.dana.id}, 'on'), (${id}, ${f.people.ruth.id}, 'on')`
    await withdraw(t.priya, id)
    expect(await statements('change_of_mind')).toEqual([4])
  })

  it('queues all of a deleted gift in one statement', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.bootsForPriya.id
    await sql`insert into idea_givers (idea_id, person_id) values (${id}, ${f.people.dana.id}), (${id}, ${f.people.ruth.id})`
    await remove(t.priya, id)
    expect(await statements('deleted_gift')).toEqual([3])
  })

  it('queues all of a recipient note in one statement', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.bootsForPriya.id
    await sql`insert into idea_subscriptions (idea_id, person_id, state) values (${id}, ${f.people.dana.id}, 'on'), (${id}, ${f.people.ruth.id}, 'on')`
    const res = await call(t.priya, 'POST', `/ideas/${id}/comments`, { body: 'One more thing' })
    expect(res.status).toBe(201)
    expect(await statements('comment')).toEqual([3])
  })
})

describe('delete', () => {
  it('removes an own yes idea and everything under it, removes stored photos after commit, and emails givers', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.bootsForPriya
    const path = `lifecycle/${randomUUID()}.png`
    const up = await service.storage.from('comment-images').upload(path, new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    expect(up.error).toBeNull()
    const [img] = await sql`
      insert into comment_images (comment_id, storage_path, content_type) values (${idea.commentIds[0]}, ${path}, 'image/png') returning id`
    await sql`insert into comment_tags (comment_id, person_id) values (${idea.commentIds[1]}, ${f.people.sam.id})`
    await sql`insert into reply_tokens (person_id, idea_id, token) values (${f.people.sam.id}, ${idea.id}, ${randomUUID()})`
    await sql`insert into idea_subscriptions (idea_id, person_id, state) values (${idea.id}, ${f.people.sam.id}, 'on') on conflict do nothing`
    const sent = capture()
    expect((await service.storage.from('comment-images').exists(path)).data).toBe(true)

    const res = await remove(t.priya, idea.id)
    expect(res.status).toBe(200)

    for (const q of [
      sql`select 1 from ideas where id = ${idea.id}`,
      sql`select 1 from comments where idea_id = ${idea.id}`,
      sql`select 1 from comment_images where id = ${img.id}`,
      sql`select 1 from comment_tags where comment_id = ${idea.commentIds[1]}`,
      sql`select 1 from idea_givers where idea_id = ${idea.id}`,
      sql`select 1 from idea_subscriptions where idea_id = ${idea.id}`,
      sql`select 1 from activity_log where idea_id = ${idea.id}`,
    ]) expect(await q).toHaveLength(0)
    expect((await sql`select idea_id from reply_tokens where person_id = ${f.people.sam.id}`)[0].idea_id).toBeNull()
    expect((await service.storage.from('comment-images').exists(path)).data).toBe(false)

    const mail = await sql`select person_id, payload, dedupe_key, sent_at from email_outbox where kind = 'deleted_gift' and dedupe_key like ${`deleted_gift:${idea.id}:%`}`
    expect(mail.map((m) => m.person_id)).toEqual([f.people.sam.id])
    expect(mail[0].dedupe_key).toBe(`deleted_gift:${idea.id}:${f.people.sam.id}`)
    expect(mail[0].payload).toEqual({ title: 'Waterproof boots', recipientId: f.people.priya.id, eventId: f.eventId, own: true })
    expect(mail[0].sent_at).not.toBeNull()

    const [log] = await sql`select idea_id, actor_id, details from activity_log where event_id = ${f.eventId} and kind = 'deleted'`
    expect(log.idea_id).toBeNull()
    expect(log.actor_id).toBe(f.people.priya.id)
    // Removed completely: the log keeps only what a digest needs to filter it, never the title.
    expect(log.details).toEqual({ recipientId: f.people.priya.id, suggestedBy: f.people.priya.id })

    expect(sent.length).toBeGreaterThan(0)
    for (const m of sent) expect(m.payload).toEqual({ eventId: f.eventId, ideaId: idea.id })

    // A second delete, and every other action, now get the standard 404.
    const unknown = await remove(t.priya, randomUUID())
    expect(unknown.status).toBe(404)
    expect(await remove(t.priya, idea.id)).toEqual(unknown)
  })

  it('emails givers only: not the deleter, not the recipient, not former participants', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.scarfForPriya.id // by alex, giver alex
    await sql`insert into idea_givers (idea_id, person_id) values (${id}, ${f.people.sam.id}), (${id}, ${f.people.dana.id})`
    await sql`update event_members set participates = false where event_id = ${f.eventId} and person_id = ${f.people.dana.id}`
    expect((await remove(t.alex, id)).status).toBe(200)
    const mail = await sql`select person_id from email_outbox where dedupe_key like ${`deleted_gift:${id}:%`}`
    expect(mail.map((m) => m.person_id)).toEqual([f.people.sam.id])
  })

  it('lets only the suggester or event creator delete someone else\'s idea, with 403 for others who can see it', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const mine = (await addIdea(f, t.sam, f.people.priya.id, 'Sam idea')).json.id
    const bys = (await addIdea(f, t.dana, f.people.ruth.id, 'Dana idea')).json.id
    expect((await remove(t.walt, mine)).status).toBe(403)
    expect((await remove(t.dana, mine)).status).toBe(403)
    expect(await sql`select 1 from ideas where id = ${mine}`).toHaveLength(1)
    expect((await remove(t.sam, mine)).status).toBe(200)
    // alex created the event.
    expect((await remove(t.alex, bys)).status).toBe(200)
    // Someone else's own idea can't be deleted by anyone but its recipient (the creator included).
    const ownOfRuth = (await addIdea(f, t.ruth, f.people.ruth.id, 'Ruth own')).json.id
    expect((await remove(t.alex, ownOfRuth)).status).toBe(403)
    expect((await remove(t.ruth, ownOfRuth)).status).toBe(200)
    // The recipient reaches DELETE only on their own ideas; another's is the standard 404.
    const hidden = (await addIdea(f, t.sam, f.people.priya.id, 'Hidden from Priya')).json.id
    const unknown = await remove(t.priya, randomUUID())
    expect(await remove(t.priya, hidden)).toEqual(unknown)
    expect(await sql`select 1 from ideas where id = ${hidden}`).toHaveLength(1)
    expect((await remove(null, hidden)).status).toBe(401)
  })

  it('gives the recipient the same response and signals whether or not the idea had a decision', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const yes = f.ideas.bootsForPriya.id // decided yes with a giver
    const plain = (await addIdea(f, t.priya, f.people.priya.id, 'Plain own idea')).json.id
    const sent = capture()
    const a = await remove(t.priya, yes)
    const sentA = sent.splice(0)
    const b = await remove(t.priya, plain)
    const sentB = sent.splice(0)
    expect(a.status).toBe(200)
    expect(a).toEqual(b)
    const shape = (m: SignalMessage[]) => m.map((x) => `${x.topic}|${Object.keys(x.payload).sort().join()}`).sort()
    expect(shape(sentA)).toEqual(shape(sentB))
    expect(shape(sentA).length).toBeGreaterThan(0)
  })

  it('does not signal the recipient when someone else deletes a hidden idea', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const sent = capture()
    expect((await remove(t.alex, f.ideas.scarfForPriya.id)).status).toBe(200)
    const topics = sent.map((m) => m.topic)
    expect(topics).toContain(await topicOf(f.people.sam.id))
    expect(topics).not.toContain(await topicOf(f.people.priya.id))
  })

  it('answers decision, move, withdraw and delete on a just-deleted idea with the standard 404', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.scarfForPriya.id
    await remove(t.alex, id)
    const unknown = await decide(t.sam, randomUUID(), { decision: 'no' })
    expect(unknown.status).toBe(404)
    expect(await decide(t.sam, id, { decision: 'no' })).toEqual(unknown)
    expect(await call(t.sam, 'POST', `/ideas/${id}/move`, { beforeId: f.ideas.bootsForPriya.id })).toEqual(
      await call(t.sam, 'POST', `/ideas/${randomUUID()}/move`, { beforeId: f.ideas.bootsForPriya.id }),
    )
    expect(await withdraw(t.priya, id)).toEqual(await withdraw(t.priya, randomUUID()))
    expect(await remove(t.sam, id)).toEqual(await remove(t.sam, randomUUID()))
  })

  it('drops pending comment and change-of-mind mail for a deleted idea at flush, and deleted-gift mail to non-participants', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.scarfForPriya.id
    const key = randomUUID()
    const row = async (kind: string, personId: string, payload: object) =>
      (await sql`insert into email_outbox (person_id, kind, dedupe_key, payload) values (${personId}, ${kind}, ${`${kind}:${key}:${personId}`}, ${sql.json(payload as any)}) returning id`)[0].id as string
    const c = await row('comment', f.people.sam.id, { ideaId: id, commentId: f.ideas.scarfForPriya.commentIds[0] })
    const m = await row('change_of_mind', f.people.alex.id, { ideaId: id, activityId: randomUUID(), restored: false })
    await remove(t.alex, id)
    const result = await flushOutbox(50, new Date(), { ids: [c, m] })
    expect(result.dropped).toBe(2)
    expect(result.sent).toBe(0)

    const g = await row('deleted_gift', f.people.dana.id, { title: 'x', recipientId: f.people.priya.id, eventId: f.eventId, own: false })
    const ok = await row('deleted_gift', f.people.sam.id, { title: 'x', recipientId: f.people.priya.id, eventId: f.eventId, own: false })
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.dana.id}`
    const second = await flushOutbox(50, new Date(), { ids: [g, ok] })
    expect(second).toMatchObject({ dropped: 1, sent: 1 })

    // Nor once the event itself is deleted.
    const again = await row('deleted_gift', f.people.walt.id, { title: 'y', recipientId: f.people.priya.id, eventId: f.eventId, own: false })
    await sql`update events set deleted_at = now() where id = ${f.eventId}`
    expect(await flushOutbox(50, new Date(), { ids: [again] })).toMatchObject({ dropped: 1, sent: 0 })
  })

  it('also works in a one-recipient event and gives non-members the standard 404', async () => {
    const f = await birthdayFixture()
    const t = await tokens(f)
    const outsider = await christmasFixture()
    const ot = await tokens(outsider)
    const id = f.ideas.legoForTheo.id
    const unknown = await decide(ot.alex, randomUUID(), { decision: 'no' })
    expect(await decide(ot.alex, id, { decision: 'no' })).toEqual(unknown)
    expect(await withdraw(ot.alex, id)).toEqual(unknown)
    expect(await remove(ot.alex, id)).toEqual(unknown)
    expect((await decide(t.priya, id, { decision: 'no' })).status).toBe(200)
  })
})

describe('removeObjects', () => {
  it('logs a storage failure instead of throwing, and does nothing for no paths', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const from = vi.spyOn(service.storage, 'from')
    await removeObjects('comment-images', [])
    expect(from).not.toHaveBeenCalled()
    from.mockImplementation(() => ({ remove: async () => ({ data: null, error: { message: 'boom' } }) }) as never)
    await expect(removeObjects('comment-images', ['a/b.png'])).resolves.toBeUndefined()
    from.mockImplementation(() => ({ remove: async () => { throw new Error('network') } }) as never)
    await expect(removeObjects('comment-images', ['a/b.png'])).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledTimes(2)
  })
})

describe('response timing and races', () => {
  it('answers the recipient before slow mail or photo removal settles, and no sooner than the floor', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.bootsForPriya.id
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    setMailerForTest(async () => {
      await gate
      return { id: 'late' }
    })
    const path = `lifecycle/${randomUUID()}.png`
    await service.storage.from('comment-images').upload(path, new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    await sql`insert into comment_images (comment_id, storage_path, content_type) values (${f.ideas.bootsForPriya.commentIds[0]}, ${path}, 'image/png')`

    // Straight to the app: the call helper waits for background work, which is what's held up here.
    const raw = (method: string, path: string) => app.request(`/api${path}`, { method, headers: bearer(t.priya) })
    for (const act of [
      () => raw('POST', `/ideas/${id}/withdraw`),
      () => raw('POST', `/ideas/${id}/restore`),
      () => raw('DELETE', `/ideas/${id}`),
    ]) {
      const started = Date.now()
      const out = await Promise.race([act(), new Promise<string>((r) => setTimeout(() => r('hung'), 4000))])
      expect(out).not.toBe('hung')
      expect(Date.now() - started).toBeGreaterThanOrEqual(190)
      expect(Date.now() - started).toBeLessThan(1000)
    }
    release()
    await backgroundSettled()
    expect((await service.storage.from('comment-images').exists(path)).data).toBe(false)
  })

  it('takes the same time whether or not mail goes out', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const plain = (await addIdea(f, t.priya, f.people.priya.id, 'No one watching')).json.id
    const started = Date.now()
    expect((await withdraw(t.priya, plain)).status).toBe(200)
    expect(Date.now() - started).toBeGreaterThanOrEqual(190)
  })

  it('a decision that loses a race with a delete is the standard 404, not a 500', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const id = f.ideas.scarfForPriya.id
    const idea = (await Idea.find(id))!
    await remove(t.alex, id)
    expect(await sql.begin((tx) => idea.decide('yes', [], f.people.sam.id, new Date(), tx))).toBe('gone')
  })

  it('does not tell a logged-in recipient about a decision on their own idea', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const sent = capture()
    expect((await decide(t.sam, f.ideas.bootsForPriya.id, { decision: 'no' })).status).toBe(200)
    const topics = sent.map((m) => m.topic)
    expect(topics).toContain(await topicOf(f.people.alex.id))
    expect(topics).not.toContain(await topicOf(f.people.priya.id))
  })
})
