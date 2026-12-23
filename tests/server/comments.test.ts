import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { sql } from '../../server/db.js'
import { setMailerForTest, type OutgoingMail } from '../../server/email/mailer.js'
import { flushOutbox } from '../../server/email/outbox.js'
import { linkFor } from '../../server/auth/links.js'
import { env } from '../../server/env.js'
import { mutate } from '../../server/mutate.js'
import { Comment } from '../../server/models/comment.js'
import { Idea } from '../../server/models/idea.js'
import { Person } from '../../server/models/person.js'
import { setSignalerForTest, type SignalMessage } from '../../server/realtime/signal.js'
import { service } from '../../server/supabase.js'
import { bearer, tokenFor } from './helpers/auth.js'
import { christmasFixture, type Fixture, type FixturePerson } from './helpers/fixtures.js'
import { holds, wrappedTokens } from './helpers/wrapped-tokens.js'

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
  return { status: res.status, text, json }
}

async function tokens(f: Any): Promise<Record<string, string>> {
  const withEmail = (Object.entries(f.people) as [string, FixturePerson][]).filter(([, p]) => p.email)
  return Object.fromEntries(await Promise.all(withEmail.map(async ([key, p]) => [key, await tokenFor(p)])))
}

const list = (token: string | null, ideaId: string) => call(token, 'GET', `/ideas/${ideaId}/comments`)
const post = (token: string | null, ideaId: string, body: unknown) => call(token, 'POST', `/ideas/${ideaId}/comments`, body)
const edit = (token: string | null, id: string, body: unknown) => call(token, 'PATCH', `/comments/${id}`, body)
const del = (token: string | null, id: string) => call(token, 'DELETE', `/comments/${id}`)
const upload = (token: string | null, body: unknown) => call(token, 'POST', '/uploads', body)
const taggable = (token: string | null, ideaId: string) => call(token, 'GET', `/ideas/${ideaId}/taggable`)
const subscribe = (token: string | null, ideaId: string, body: unknown) => call(token, 'PUT', `/ideas/${ideaId}/subscription`, body)

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
const capture = () => {
  const sent: SignalMessage[] = []
  setSignalerForTest(async (m) => void sent.push(...m))
  return sent
}
const captureMail = () => {
  const sent: OutgoingMail[] = []
  setMailerForTest(async (m) => {
    sent.push(m)
    return { id: randomUUID() }
  })
  return sent
}
const topicOf = async (id: string) => `user:${(await sql`select auth_user_id from people where id = ${id}`)[0].auth_user_id}`
const emailsFor = (commentId: string) =>
  sql`select person_id, dedupe_key, payload, sent_at from email_outbox
      where kind = 'comment' and payload->>'commentId' = ${commentId} order by dedupe_key`
const personOf = async (f: Any, key: string) => (await Person.get(f.people[key].id))!
const sub = async (ideaId: string, personId: string) =>
  (await sql`select state from idea_subscriptions where idea_id = ${ideaId} and person_id = ${personId}`)[0]?.state ?? null

async function uploadFor(token: string, idea: { id: string }, personId: string, bytes = PNG, type = 'image/png') {
  const up = await upload(token, { ideaId: idea.id, contentType: type, size: bytes.length })
  expect(up.status).toBe(200)
  expect(up.json.path.startsWith(`${idea.id}/${personId}/`)).toBe(true)
  const put = await service.storage.from('comment-images').uploadToSignedUrl(up.json.path, up.json.token, new Blob([bytes], { type }))
  expect(put.error).toBeNull()
  return up.json.path as string
}

describe('Comment.visibleFor', () => {
  it('shows each viewer exactly what the secrecy table allows, and never leaks hidden bodies', async () => {
    const f: Any = await christmasFixture()
    const [boots, scarf] = [f.ideas.bootsForPriya.commentIds, f.ideas.scarfForPriya.commentIds]
    const bodies = {
      note: 'Size 8, any dark colour is fine.',
      alexBoots: 'Checking the sales.',
      samBoots: 'I will get these.',
      alexScarf: 'The grey one from that shop on Main Street.',
      samScarf: 'She mentioned liking green more.',
      dollhouse: 'Maybe the smaller one.',
    }
    const ids = (r: { notes: { body: string }[]; comments: { body: string }[] } | null) =>
      r && { notes: r.notes.map((c) => c.body), comments: r.comments.map((c) => c.body) }
    expect(boots).toHaveLength(3)
    expect(scarf).toHaveLength(2)

    const others = ['alex', 'sam', 'dana', 'ruth', 'walt', 'mei', 'raj']
    for (const key of others) {
      const v = await personOf(f, key)
      expect(ids(await Comment.visibleFor(v, f.ideas.bootsForPriya.id))).toEqual({
        notes: [bodies.note],
        comments: [bodies.alexBoots, bodies.samBoots],
      })
      expect(ids(await Comment.visibleFor(v, f.ideas.scarfForPriya.id))).toEqual({
        notes: [],
        comments: [bodies.alexScarf, bodies.samScarf],
      })
      expect(ids(await Comment.visibleFor(v, f.ideas.dollhouseForZoe.id))).toEqual({ notes: [], comments: [bodies.dollhouse] })
    }

    const priya = await personOf(f, 'priya')
    const own = await Comment.visibleFor(priya, f.ideas.bootsForPriya.id)
    expect(ids(own)).toEqual({ notes: [bodies.note], comments: [] })
    const mine = JSON.stringify(own)
    for (const hidden of [bodies.alexBoots, bodies.samBoots]) expect(mine).not.toContain(hidden)
    // Someone else's idea for her: nothing at all, the same as an unknown idea.
    expect(await Comment.visibleFor(priya, f.ideas.scarfForPriya.id)).toBeNull()
    expect(await Comment.visibleFor(priya, randomUUID())).toBeNull()
    // Zoe doesn't participate, so she sees nothing anywhere.
    const zoe = await personOf(f, 'zoe')
    expect(await Comment.visibleFor(zoe, f.ideas.dollhouseForZoe.id)).toBeNull()
    expect(await Comment.visibleFor(zoe, f.ideas.bootsForPriya.id)).toBeNull()
  })

  it('orders by created_at then id, leaves out deleted comments and exposes no private fields', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.puzzleForRuth
    const at = new Date('2026-11-04T12:00:00Z')
    const rows = [
      ['b', 'walt'],
      ['a', 'alex'],
      ['gone', 'sam'],
    ]
    const made: string[] = []
    for (const [body, by] of rows) {
      const [c] = await sql`
        insert into comments (idea_id, author_id, body, created_at, source, email_message_id, deleted_at)
        values (${idea.id}, ${f.people[by].id}, ${body}, ${at}, 'email', ${`<${randomUUID()}@x>`}, ${body === 'gone' ? at : null})
        returning id`
      made.push(c.id)
    }
    const view = await Comment.visibleFor(await personOf(f, 'priya'), idea.id)
    const expected = [
      { id: made[0], body: 'b' },
      { id: made[1], body: 'a' },
    ].sort((x, y) => (x.id < y.id ? -1 : 1))
    expect(view!.comments.map((c) => c.id)).toEqual(expected.map((c) => c.id))
    const text = JSON.stringify(view)
    expect(text).not.toContain('gone')
    expect(text).not.toContain('email_message_id')
    expect(text).not.toContain('@example.test')
    expect(view!.comments[0]).toEqual({
      id: expect.any(String),
      author: expect.objectContaining({ id: expect.any(String), name: expect.any(String) }),
      body: expect.any(String),
      source: 'email',
      createdAt: at.toISOString(),
      editedAt: null,
      images: [],
      tags: [],
      mine: false,
    })
  })
})

describe('GET /api/ideas/:id/comments', () => {
  it('returns {notes, comments} with an empty comments list for the recipient, and the standard 404 elsewhere', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const own = await list(t.priya, f.ideas.bootsForPriya.id)
    expect(own.status).toBe(200)
    expect(Object.keys(own.json).sort()).toEqual(['comments', 'notes'])
    expect(own.json.comments).toEqual([])
    expect(own.json.notes).toHaveLength(1)
    expect(own.json.notes[0].mine).toBe(true)
    const alex = await list(t.alex, f.ideas.bootsForPriya.id)
    expect(alex.json.notes).toHaveLength(1)
    expect(alex.json.notes[0].mine).toBe(false)
    expect(alex.json.comments).toHaveLength(2)
    expect(alex.json.comments.find((c: any) => c.mine).author.id).toBe(f.people.alex.id)

    const unknown = await list(t.priya, randomUUID())
    expect(unknown.status).toBe(404)
    expect(await list(t.priya, f.ideas.scarfForPriya.id)).toEqual(unknown)
    expect(await list(t.priya, 'not-a-uuid')).toEqual(unknown)
    expect((await list(null, f.ideas.bootsForPriya.id)).status).toBe(401)
  })

  it('gives the recipient a byte-identical view of their own idea before and after others comment', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const before = await list(t.priya, f.ideas.bootsForPriya.id)
    const viewBefore = await call(t.priya, 'GET', `/occurrences/${f.occurrenceId}/view`)
    expect((await post(t.alex, f.ideas.bootsForPriya.id, { body: 'Another thought' })).status).toBe(201)
    expect((await post(t.sam, f.ideas.bootsForPriya.id, { body: 'Hidden from her' })).status).toBe(201)
    const [c] = await sql`select id from comments where idea_id = ${f.ideas.bootsForPriya.id} and body = 'Another thought'`
    expect((await edit(t.alex, c.id, { body: 'Edited thought' })).status).toBe(200)
    expect((await del(t.alex, c.id)).status).toBe(200)
    expect(await list(t.priya, f.ideas.bootsForPriya.id)).toEqual(before)
    expect((await call(t.priya, 'GET', `/occurrences/${f.occurrenceId}/view`)).text).toBe(viewBefore.text)
  })
})

describe('POST /api/ideas/:id/comments', () => {
  it('stores a recipient note on their own idea, taking at least 200ms, and does not subscribe them', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const started = Date.now()
    const res = await post(t.priya, f.ideas.bootsForPriya.id, { body: '  Also fine in navy  ' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(195)
    expect(res.status).toBe(201)
    const [row] = await sql`select author_id, body, source from comments where id = ${res.json.id}`
    expect(row).toEqual({ author_id: f.people.priya.id, body: 'Also fine in navy', source: 'web' })
    expect(await sub(f.ideas.bootsForPriya.id, f.people.priya.id)).toBeNull()
    const own = await list(t.priya, f.ideas.bootsForPriya.id)
    expect(own.json.notes.map((n: any) => n.body)).toEqual(['Size 8, any dark colour is fine.', 'Also fine in navy'])
  })

  it('gives the recipient the standard 404 for someone else’s idea, before reading the body', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const unknown = await post(t.priya, randomUUID(), { body: 'hi' })
    expect(unknown.status).toBe(404)
    for (const body of [{ body: 'hi' }, 'junk', {}]) {
      expect(await post(t.priya, f.ideas.scarfForPriya.id, body)).toEqual(unknown)
    }
    expect((await sql`select 1 from comments where idea_id = ${f.ideas.scarfForPriya.id}`).length).toBe(2)
    // Zoe is only a recipient, but others can still comment on her idea.
    expect(await post(t.alex, f.ideas.dollhouseForZoe.id, { body: 'ok' })).toMatchObject({ status: 201 })
  })

  it('stores a comment, subscribes the author, logs without the body and signals everyone but the recipient', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const signals = capture()
    const res = await post(t.dana, f.ideas.scarfForPriya.id, { body: 'I could chip in' })
    expect(res.status).toBe(201)
    expect(await sub(f.ideas.scarfForPriya.id, f.people.dana.id)).toBe('on')
    const [log] = await sql`select kind, details, actor_id, idea_id from activity_log where kind = 'comment_added' and details->>'commentId' = ${res.json.id}`
    expect(log).toMatchObject({ details: { commentId: res.json.id }, actor_id: f.people.dana.id, idea_id: f.ideas.scarfForPriya.id })
    expect(JSON.stringify(log)).not.toContain('chip in')
    const priyaTopic = await topicOf(f.people.priya.id)
    expect(signals.some((s) => s.topic === priyaTopic)).toBe(false)
    expect(signals.map((s) => s.topic)).toContain(await topicOf(f.people.alex.id))
    for (const s of signals) expect(s.payload).toEqual({ eventId: f.eventId, ideaId: f.ideas.scarfForPriya.id })
  })

  it('signals the recipient about their own note, and only that', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const signals = capture()
    await post(t.priya, f.ideas.bootsForPriya.id, { body: 'note' })
    expect(signals.map((s) => s.topic)).toContain(await topicOf(f.people.priya.id))
    signals.length = 0
    await post(t.alex, f.ideas.bootsForPriya.id, { body: 'hidden from her' })
    expect(signals.map((s) => s.topic)).not.toContain(await topicOf(f.people.priya.id))
  })

  it('round-trips markup as plain text, trims, and rejects blank and over-long bodies', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const evil = '<script>alert(1)</script> & <b>bold</b>'
    const ok = await post(t.alex, f.ideas.scarfForPriya.id, { body: `\n ${evil}  ` })
    expect(ok.status).toBe(201)
    const got = await list(t.sam, f.ideas.scarfForPriya.id)
    expect(got.json.comments.at(-1).body).toBe(evil)
    for (const body of [{ body: '   ' }, { body: '' }, {}, { body: 5 }, { body: 'x'.repeat(10_001) }, { body: 'x', taggedIds: 'no' }, { body: 'x', imagePaths: [1] }]) {
      expect((await post(t.alex, f.ideas.scarfForPriya.id, body)).status).toBe(400)
    }
    expect((await post(t.alex, f.ideas.scarfForPriya.id, { body: 'x'.repeat(10_000) })).status).toBe(201)
    expect((await post(t.alex, f.ideas.scarfForPriya.id, 'junk')).status).toBe(400)
  })

  it('answers the standard 404 on a just-deleted idea, and when a delete commits mid-request', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const unknown = await post(t.alex, randomUUID(), { body: 'hi' })
    const gone = f.ideas.puzzleForRuth
    expect((await call(t.walt, 'DELETE', `/ideas/${gone.id}`)).status).toBe(200)
    expect(await post(t.alex, gone.id, { body: 'late' })).toEqual(unknown)
    expect(await list(t.alex, gone.id)).toEqual(await list(t.alex, randomUUID()))

    // The delete lands after the idea was resolved but before the insert: a foreign-key failure.
    const alex = await personOf(f, 'alex')
    const live = (await Idea.find(f.ideas.scarfForPriya.id))!
    const stale = { idea: live, facts: { recipientId: live.recipientId, suggestedBy: live.suggestedBy, recipientActive: true }, access: 'group' as const, occurrenceDate: '2999-01-01' }
    await sql`delete from ideas where id = ${live.id}`
    vi.spyOn(Idea, 'resolve').mockResolvedValue(stale)
    const res = await post(t.alex, live.id, { body: 'raced' })
    expect(res).toEqual(unknown)
    await expect(
      mutate((ctx) => Comment.post(ctx, { idea: live, author: alex, body: 'raced', images: [], taggedIds: [], source: 'web' })),
    ).rejects.toMatchObject({ status: 404, body: { error: 'not_found' } })
  })

  it('emails subscribers only, never the author or the recipient, with one dedupe key each', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const mail = captureMail()
    const idea = f.ideas.scarfForPriya // subscribers: alex, sam
    const res = await post(t.alex, idea.id, { body: 'Thoughts?' })
    expect(res.status).toBe(201)
    const rows = await emailsFor(res.json.id)
    expect(rows.map((r) => r.person_id)).toEqual([f.people.sam.id])
    expect(rows[0].dedupe_key).toBe(`comment:${res.json.id}:${f.people.sam.id}`)
    expect(rows[0].payload).toEqual({ ideaId: idea.id, commentId: res.json.id })
    expect(rows[0].sent_at).not.toBeNull()
    expect(mail.map((m) => m.to)).toEqual([f.people.sam.email])
  })

  it('emails subscribers about a recipient’s own note, never the recipient', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const mail = captureMail()
    const res = await post(t.priya, f.ideas.bootsForPriya.id, { body: 'Navy works too' })
    const rows = await emailsFor(res.json.id)
    expect(rows.map((r) => r.person_id)).toEqual([f.people.alex.id])
    expect(mail.map((m) => m.to)).toEqual([f.people.alex.email])
  })

  it('subscribes and emails tagged people once even when they were also subscribed', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const mail = captureMail()
    const idea = f.ideas.scarfForPriya
    const res = await post(t.dana, idea.id, { body: 'Hello both', taggedIds: [f.people.sam.id, f.people.ruth.id, f.people.sam.id] })
    expect(res.status).toBe(201)
    const rows = await emailsFor(res.json.id)
    // alex and sam subscribed; ruth was tagged; sam is both; dana wrote it.
    expect(rows.map((r) => r.person_id).sort()).toEqual([f.people.alex.id, f.people.ruth.id, f.people.sam.id].sort())
    expect(mail).toHaveLength(3)
    expect(await sub(idea.id, f.people.ruth.id)).toBe('on')
    const tags = await sql`select person_id from comment_tags where comment_id = ${res.json.id}`
    expect(tags.map((r) => r.person_id).sort()).toEqual([f.people.ruth.id, f.people.sam.id].sort())
    const view = await list(t.alex, idea.id)
    expect(view.json.comments.at(-1).tags.map((p: any) => p.id).sort()).toEqual([f.people.ruth.id, f.people.sam.id].sort())
  })

  it('never mails an author their own comment, and keeps an opted-out person out after they comment', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    await sql`update idea_subscriptions set state = 'off' where idea_id = ${idea.id} and person_id = ${f.people.sam.id}`
    const mail = captureMail()
    const res = await post(t.sam, idea.id, { body: 'Back again' })
    expect(await sub(idea.id, f.people.sam.id)).toBe('off')
    expect((await emailsFor(res.json.id)).map((r) => r.person_id)).toEqual([f.people.alex.id])
    expect(mail.map((m) => m.to)).toEqual([f.people.alex.email])
    // Later comments by others don't reach sam either.
    const next = await post(t.alex, idea.id, { body: 'Anyone?' })
    expect(await emailsFor(next.json.id)).toEqual([])
  })

  it('rejects tags the policy refuses with a 400: recipient, self, non-participants and strangers', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const before = (await sql`select count(*)::int as n from comments`)[0].n
    // One message for every failure, so none of them says why (or who can't see what).
    const messages = new Set<string>()
    const attempts: [string, string, string][] = [
      [t.alex, idea.id, f.people.priya.id],
      [t.alex, idea.id, f.people.alex.id],
      [t.alex, idea.id, f.people.zoe.id],
      [t.alex, idea.id, randomUUID()],
      [t.alex, idea.id, 'nope'],
      [t.priya, f.ideas.bootsForPriya.id, f.people.priya.id],
    ]
    for (const [token, ideaId, id] of attempts) {
      const res = await post(token, ideaId, { body: 'x', taggedIds: [id] })
      expect(res.status).toBe(400)
      messages.add(res.json.error)
    }
    expect([...messages]).toEqual(['Tag only people taking part in this event.'])
    expect((await post(t.alex, idea.id, { body: 'x', taggedIds: Array.from({ length: 51 }, () => randomUUID()) })).status).toBe(400)
    expect((await sql`select count(*)::int as n from comments`)[0].n).toBe(before)
    // A removed member can't be tagged.
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.mei.id}`
    expect((await post(t.alex, idea.id, { body: 'x', taggedIds: [f.people.mei.id] })).status).toBe(400)
  })

  it('lets a person tag in their own note, and the tagged person gets the mail', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const mail = captureMail()
    const res = await post(t.priya, f.ideas.bootsForPriya.id, { body: 'See this', taggedIds: [f.people.ruth.id] })
    expect(res.status).toBe(201)
    expect(mail.map((m) => m.to).sort()).toEqual([f.people.alex.email, f.people.ruth.email].sort())
  })
})

describe('taggable', () => {
  it('lists participants other than the viewer and marks the recipient blocked', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const res = await taggable(t.alex, f.ideas.scarfForPriya.id)
    expect(res.status).toBe(200)
    const byId = Object.fromEntries(res.json.people.map((p: any) => [p.id, p]))
    expect(Object.keys(byId).sort()).toEqual(
      ['priya', 'sam', 'dana', 'ruth', 'walt', 'mei', 'raj'].map((k) => f.people[k].id).sort(),
    )
    expect(byId[f.people.priya.id]).toMatchObject({ name: 'Priya', blocked: true })
    expect(byId[f.people.sam.id]).toMatchObject({ name: 'Sam', blocked: false })
    expect(byId[f.people.zoe.id]).toBeUndefined()
    expect(byId[f.people.alex.id]).toBeUndefined()
  })

  it('lets the recipient tag in notes on their own idea, and hides everything else from them', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const own = await taggable(t.priya, f.ideas.bootsForPriya.id)
    expect(own.status).toBe(200)
    const ids = own.json.people.map((p: any) => p.id).sort()
    expect(ids).toEqual(['alex', 'sam', 'dana', 'ruth', 'walt', 'mei', 'raj'].map((k) => f.people[k].id).sort())
    expect(own.json.people.every((p: any) => p.blocked === false)).toBe(true)
    const unknown = await taggable(t.priya, randomUUID())
    expect(unknown.status).toBe(404)
    expect(await taggable(t.priya, f.ideas.scarfForPriya.id)).toEqual(unknown)
  })
})

describe('subscription', () => {
  it('lets a participant switch it on and off, and rejects a bad body', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    expect((await subscribe(t.dana, idea.id, { on: true })).status).toBe(200)
    expect(await sub(idea.id, f.people.dana.id)).toBe('on')
    expect((await subscribe(t.dana, idea.id, { on: false })).status).toBe(200)
    expect(await sub(idea.id, f.people.dana.id)).toBe('off')
    expect((await subscribe(t.dana, idea.id, { on: 'yes' })).status).toBe(400)
    expect((await subscribe(t.dana, idea.id, 'junk')).status).toBe(400)
  })

  it('gives the recipient the standard 404, even on their own idea', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const unknown = await subscribe(t.priya, randomUUID(), { on: true })
    expect(unknown.status).toBe(404)
    for (const idea of [f.ideas.bootsForPriya, f.ideas.scarfForPriya]) {
      expect(await subscribe(t.priya, idea.id, { on: true })).toEqual(unknown)
      expect(await subscribe(t.priya, idea.id, 'junk')).toEqual(unknown)
    }
    expect(await sub(f.ideas.bootsForPriya.id, f.people.priya.id)).toBeNull()
  })
})

describe('uploads and photos', () => {
  it('accepts JPEG, PNG, WebP and GIF up to 10 MB and signs a path under the idea and person', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    for (const [type, ext] of [['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'], ['image/gif', 'gif']]) {
      const res = await upload(t.alex, { ideaId: f.ideas.scarfForPriya.id, contentType: type, size: 10 * 1024 * 1024 })
      expect(res.status).toBe(200)
      expect(res.json.path).toMatch(new RegExp(`^${f.ideas.scarfForPriya.id}/${f.people.alex.id}/[0-9a-f-]{36}\\.${ext}$`))
      expect(res.json.uploadUrl).toContain('/storage/v1/object/upload/sign/comment-images/')
    }
    for (const bad of [
      { contentType: 'image/svg+xml', size: 10 },
      { contentType: 'application/pdf', size: 10 },
      { contentType: 'image/png', size: 10 * 1024 * 1024 + 1 },
      { contentType: 'image/png', size: 0 },
      { contentType: 'image/png', size: 1.5 },
      { contentType: 'image/png' },
      { size: 10 },
    ]) {
      expect((await upload(t.alex, { ideaId: f.ideas.scarfForPriya.id, ...bad })).status).toBe(400)
    }
  })

  it('is gated by the idea: the recipient can upload for their own notes only, and outsiders get the standard 404', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const body = (ideaId: string) => ({ ideaId, contentType: 'image/png', size: 100 })
    expect((await upload(t.priya, body(f.ideas.bootsForPriya.id))).status).toBe(200)
    const unknown = await upload(t.priya, body(randomUUID()))
    expect(unknown.status).toBe(404)
    expect(await upload(t.priya, body(f.ideas.scarfForPriya.id))).toEqual(unknown)
    expect(await upload(t.alex, body('not-a-uuid'))).toEqual(unknown)
    expect((await upload(null, body(f.ideas.bootsForPriya.id))).status).toBe(401)
  })

  it('allows 60 uploads per person per hour', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    await sql`insert into rate_limits (key, window_start, count) values (${`comment-image:person:${f.people.alex.id}`}, now(), 60)`
    const res = await upload(t.alex, { ideaId: f.ideas.scarfForPriya.id, contentType: 'image/png', size: 10 })
    expect(res.status).toBe(429)
    expect((await upload(t.sam, { ideaId: f.ideas.scarfForPriya.id, contentType: 'image/png', size: 10 })).status).toBe(200)
  })

  it('attaches verified photos, takes the type from storage, and issues read URLs only to those who can see the comment', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.bootsForPriya
    const path = await uploadFor(t.alex, idea, f.people.alex.id)
    const res = await post(t.alex, idea.id, { body: '', imagePaths: [path] })
    expect(res.status).toBe(201)
    const [img] = await sql`select storage_path, content_type from comment_images where comment_id = ${res.json.id}`
    expect(img).toEqual({ storage_path: path, content_type: 'image/png' })

    const mine = await list(t.sam, idea.id)
    const withPhoto = mine.json.comments.find((c: any) => c.id === res.json.id)
    expect(withPhoto.images).toHaveLength(1)
    expect(withPhoto.images[0].contentType).toBe('image/png')
    const fetched = await fetch(withPhoto.images[0].url)
    expect(fetched.status).toBe(200)
    expect([...new Uint8Array(await fetched.arrayBuffer())]).toEqual([...PNG])

    // The recipient can't see this comment, so nothing about its photo reaches her.
    const hidden = await list(t.priya, idea.id)
    expect(hidden.text).not.toContain(path)
    expect(hidden.text).not.toContain(res.json.id)
    expect(hidden.text).not.toContain('token=')
  })

  it('redoes an attached photo with its own color profile in plain sRGB', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.bootsForPriya
    const p3 = new Uint8Array(await sharp({ create: { width: 8, height: 8, channels: 3, background: '#c83c3c' } }).withIccProfile('p3').png().toBuffer())
    const path = await uploadFor(t.alex, idea, f.people.alex.id, p3)
    expect((await post(t.alex, idea.id, { body: '', imagePaths: [path] })).status).toBe(201)
    const { data } = await service.storage.from('comment-images').download(path)
    const meta = await sharp(Buffer.from(await data!.arrayBuffer())).metadata()
    expect([meta.format, meta.icc]).toEqual(['png', undefined])
  })

  it('refuses photos from the wrong prefix, missing objects, reused paths, and too many', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const own = await uploadFor(t.alex, idea, f.people.alex.id)
    const theirs = await uploadFor(t.sam, idea, f.people.sam.id)
    const otherIdea = await uploadFor(t.alex, f.ideas.dollhouseForZoe, f.people.alex.id)
    const missing = `${idea.id}/${f.people.alex.id}/${randomUUID()}.png`
    for (const imagePaths of [[theirs], [otherIdea], [missing], [`${own}/../x`], [own, own].concat(Array(10).fill(own)), 'nope', [own.replace('.png', '.exe')]]) {
      expect((await post(t.alex, idea.id, { body: 'x', imagePaths })).status).toBe(400)
    }
    expect((await post(t.alex, idea.id, { body: 'x', imagePaths: [own] })).status).toBe(201)
    // Already attached to a comment: can't be claimed again.
    expect((await post(t.alex, idea.id, { body: 'y', imagePaths: [own] })).status).toBe(400)
    expect((await sql`select count(*)::int as n from comment_images where storage_path = ${own}`)[0].n).toBe(1)
  })
})

describe('edit and delete', () => {
  it('lets only the author edit; others who can see it get 403, others who cannot get the standard 404', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const [alexComment] = f.ideas.scarfForPriya.commentIds
    const mail = captureMail()
    const signals = capture()
    const res = await edit(t.alex, alexComment, { body: '  Updated words ' })
    expect(res.status).toBe(200)
    const [row] = await sql`select body, edited_at from comments where id = ${alexComment}`
    expect(row.body).toBe('Updated words')
    expect(row.edited_at).not.toBeNull()
    expect(mail).toHaveLength(0)
    expect((await sql`select 1 from email_outbox where payload->>'commentId' = ${alexComment}`).length).toBe(0)
    expect(signals.length).toBeGreaterThan(0)
    expect((await list(t.sam, f.ideas.scarfForPriya.id)).json.comments[0].editedAt).not.toBeNull()

    expect((await edit(t.sam, alexComment, { body: 'mine now' })).status).toBe(403)
    expect((await del(t.sam, alexComment)).status).toBe(403)
    expect((await sql`select body from comments where id = ${alexComment}`)[0].body).toBe('Updated words')

    const unknown = await edit(t.priya, randomUUID(), { body: 'x' })
    expect(unknown.status).toBe(404)
    // Hidden from the recipient: the comment on her own idea, and the one on someone else's.
    const [hiddenOnOwn] = f.ideas.bootsForPriya.commentIds.slice(1)
    for (const id of [hiddenOnOwn, alexComment]) {
      expect(await edit(t.priya, id, { body: 'x' })).toEqual(unknown)
      expect(await del(t.priya, id)).toEqual(unknown)
      expect(await edit(t.priya, id, 'junk')).toEqual(unknown)
    }
    expect(await del(t.priya, randomUUID())).toEqual(unknown)
    expect((await edit(t.alex, alexComment, { body: '   ' })).status).toBe(400)
    expect((await edit(null, alexComment, { body: 'x' })).status).toBe(401)
  })

  it('signals comment changes to everyone but the recipient, and to the recipient for their own note', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const signals = capture()
    await edit(t.alex, f.ideas.bootsForPriya.commentIds[1], { body: 'quiet change' })
    expect(signals.length).toBeGreaterThan(0)
    expect(signals.map((s) => s.topic)).not.toContain(await topicOf(f.people.priya.id))
    signals.length = 0
    await edit(t.priya, f.ideas.bootsForPriya.commentIds[0], { body: 'my note, revised' })
    expect(signals.map((s) => s.topic)).toContain(await topicOf(f.people.priya.id))
  })

  it('floors the recipient’s own note edit and delete at 200ms', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const note = f.ideas.bootsForPriya.commentIds[0]
    let started = Date.now()
    expect((await edit(t.priya, note, { body: 'revised' })).status).toBe(200)
    expect(Date.now() - started).toBeGreaterThanOrEqual(195)
    started = Date.now()
    expect((await del(t.priya, note)).status).toBe(200)
    expect(Date.now() - started).toBeGreaterThanOrEqual(195)
    expect((await list(t.priya, f.ideas.bootsForPriya.id)).json.notes).toEqual([])
  })

  it('soft-deletes, removes photos after the response, and then treats the comment as gone', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const path = await uploadFor(t.alex, idea, f.people.alex.id)
    const made = await post(t.alex, idea.id, { body: 'with photo', imagePaths: [path] })
    expect((await service.storage.from('comment-images').exists(path)).data).toBe(true)
    const res = await del(t.alex, made.json.id)
    expect(res.status).toBe(200)
    const [row] = await sql`select deleted_at from comments where id = ${made.json.id}`
    expect(row.deleted_at).not.toBeNull()
    expect((await service.storage.from('comment-images').exists(path)).data).toBe(false)
    expect((await list(t.sam, idea.id)).text).not.toContain('with photo')
    const unknown = await edit(t.alex, randomUUID(), { body: 'x' })
    expect(await edit(t.alex, made.json.id, { body: 'x' })).toEqual(unknown)
    expect(await del(t.alex, made.json.id)).toEqual(unknown)
    // The idea's comment count drops it too.
    const view = await call(t.sam, 'GET', `/occurrences/${f.occurrenceId}/view`)
    const card = view.json.recipients.flatMap((r: any) => r.ideas).find((i: any) => i.id === idea.id)
    expect(card.commentCount).toBe(2)
  })

  it('gives an author who has since become hidden the standard 404', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const [samComment] = [f.ideas.scarfForPriya.commentIds[1]]
    await sql`update event_members set participates = false where event_id = ${f.eventId} and person_id = ${f.people.sam.id}`
    const unknown = await edit(t.sam, randomUUID(), { body: 'x' })
    expect(await edit(t.sam, samComment, { body: 'x' })).toEqual(unknown)
    expect(await del(t.sam, samComment)).toEqual(unknown)
  })
})

describe('pending comment mail', () => {
  const queue = async (f: Any, commentId: string, personKey: string, ideaId: string) => {
    const [row] = await sql`
      insert into email_outbox (person_id, kind, dedupe_key, payload)
      values (${f.people[personKey].id}, 'comment', ${`comment:${commentId}:${randomUUID()}`}, ${sql.json({ ideaId, commentId })})
      returning id`
    return row.id as string
  }

  it('is sent while the comment is visible and dropped once it is deleted', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const [commentId, other] = idea.commentIds
    const keep = await queue(f, commentId, 'dana', idea.id)
    const mail = captureMail()
    expect(await flushOutbox(10, new Date(), { ids: [keep] })).toMatchObject({ sent: 1, dropped: 0 })
    expect(mail).toHaveLength(1)

    const doomed = await queue(f, other, 'dana', idea.id)
    await sql`update comments set deleted_at = now() where id = ${other}`
    expect(await flushOutbox(10, new Date(), { ids: [doomed] })).toMatchObject({ sent: 0, dropped: 1 })
    expect(mail).toHaveLength(1)
  })

  it('is dropped for a missing comment, one on another idea, and one the person can no longer see', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.bootsForPriya
    const mail = captureMail()
    const cases = [
      await queue(f, randomUUID(), 'dana', idea.id),
      await queue(f, f.ideas.scarfForPriya.commentIds[0], 'dana', idea.id),
      await queue(f, idea.commentIds[1], 'dana', 'not-an-id'),
    ]
    expect(await flushOutbox(10, new Date(), { ids: cases })).toMatchObject({ sent: 0, dropped: 3 })
    expect(mail).toHaveLength(0)
    // Priya is the recipient of the boots idea; her own note is visible to others but nothing else is to her.
    const hidden = await queue(f, idea.commentIds[1], 'priya', idea.id)
    expect(await flushOutbox(10, new Date(), { ids: [hidden] })).toMatchObject({ sent: 0, dropped: 1 })
    expect(mail).toHaveLength(0)
  })
})

describe('token links in comments, from any source', () => {
  const secret = 'S3cretT0ken-abcdefghijklmnopqrstuvwxyz_0123'

  it('replaces a sign-in link pasted on the web, and mails only the replacement', async () => {
    const sent: OutgoingMail[] = []
    setMailerForTest(async (m) => {
      sent.push(m)
      return { id: randomUUID() }
    })
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const res = await post(t.sam, idea.id, { body: `Get in with ${env.APP_URL}/l/${secret}?next=%2F and https://shop.test/boots` })
    expect(res.status).toBe(201)
    await backgroundSettled()
    const [row] = await sql`select body from comments where idea_id = ${idea.id} and source = 'web' order by created_at desc limit 1`
    expect(row.body).toBe('Get in with [link removed] and https://shop.test/boots')
    expect(sent.map((m) => `${m.html}${m.text}`).join('')).not.toContain(secret)
  })

  it('replaces one added by an edit', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const made = await post(t.sam, idea.id, { body: 'First' })
    const { id } = JSON.parse(made.text) as { id: string }
    expect((await edit(t.sam, id, { body: `Now ${env.APP_URL}/settings?sensitive=${secret}` })).status).toBe(200)
    const [row] = await sql`select body from comments where id = ${id}`
    expect(row.body).toBe('Now [link removed]')
  })
})

describe('real tokens in comments, wherever they stand', () => {
  it('replaces each one, wrapped or not, on the web, and mails only the replacement', async () => {
    const sent: OutgoingMail[] = []
    setMailerForTest(async (m) => {
      sent.push(m)
      return { id: randomUUID() }
    })
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const forms = await wrappedTokens(f.people.sam.id, idea.id, new Date())
    for (const form of forms) {
      const res = await post(t.sam, idea.id, { body: `See ${form.text}\nthanks` })
      expect(res.status, form.label).toBe(201)
      const [row] = await sql`select body from comments where id = ${JSON.parse(res.text).id}`
      expect(holds(row.body, form.secret), form.label).toBe(false)
      expect(row.body, form.label).toContain('[link removed]')
      expect(row.body, form.label).toContain('thanks')
    }
    for (const m of sent) for (const form of forms) expect(holds(`${m.html}${m.text}`, form.secret)).toBe(false)
  })

  it('does the same on an edit', async () => {
    setMailerForTest(async () => ({ id: randomUUID() }))
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const forms = await wrappedTokens(f.people.sam.id, idea.id, new Date())
    const made = await post(t.sam, idea.id, { body: 'First' })
    const { id } = JSON.parse(made.text) as { id: string }
    for (const form of forms) {
      expect((await edit(t.sam, id, { body: `Now ${form.text}` })).status, form.label).toBe(200)
      const [row] = await sql`select body from comments where id = ${id}`
      expect(holds(row.body, form.secret), form.label).toBe(false)
    }
  })

  it('takes out only the token, including when it runs into the next word', async () => {
    setMailerForTest(async () => ({ id: randomUUID() }))
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const link = await linkFor(f.people.sam, '/', new Date())
    const token = link.split('/l/')[1].split('?')[0]
    const res = await post(t.sam, idea.id, { body: `Before ${token.slice(0, 20)}\n${token.slice(20)}\nafter it` })
    const [row] = await sql`select body from comments where id = ${JSON.parse(res.text).id}`
    expect(row.body).toBe('Before [link removed]\nafter it')
  })

  it('leaves a long identifier alone', async () => {
    setMailerForTest(async () => ({ id: randomUUID() }))
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const body = 'ThisIsAReallyLongCamelCaseIdentifierName123 and da39a3ee5e6b4b0d3255bfef95601890afd80709'
    const res = await post(t.sam, f.ideas.scarfForPriya.id, { body })
    const [row] = await sql`select body from comments where id = ${JSON.parse(res.text).id}`
    expect(row.body).toBe(body)
  })
})

describe('Comment.post for email', () => {
  it('stores source and message id without exposing them', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const alex = await personOf(f, 'alex')
    const idea = (await Idea.find(f.ideas.scarfForPriya.id))!
    const messageId = `<${randomUUID()}@mail.test>`
    const made = await mutate((ctx) =>
      Comment.post(ctx, { idea, author: alex, body: 'By email', images: [], taggedIds: [], source: 'email', emailMessageId: messageId }),
    )
    await backgroundSettled()
    const [row] = await sql`select source, email_message_id from comments where id = ${made.id}`
    expect(row).toEqual({ source: 'email', email_message_id: messageId })
    const res = await list(t.sam, idea.id)
    expect(res.text).not.toContain(messageId)
    expect(res.text).not.toContain(f.people.alex.email)
  })

  it('refuses an author who may not see the idea', async () => {
    const f: Any = await christmasFixture()
    const priya = await personOf(f, 'priya')
    const idea = (await Idea.find(f.ideas.scarfForPriya.id))!
    await expect(
      mutate((ctx) => Comment.post(ctx, { idea, author: priya, body: 'hi', images: [], taggedIds: [], source: 'web' })),
    ).rejects.toMatchObject({ status: 404 })
  })
})

describe('review fixes', () => {
  it('words its refusals without the word comment, since a recipient may read them', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const blank = await post(t.alex, idea.id, { body: '  ' })
    const long = await post(t.alex, idea.id, { body: 'x'.repeat(10_001) })
    const paths = Array.from({ length: 11 }, () => `${idea.id}/${f.people.alex.id}/${randomUUID()}.png`)
    const many = await post(t.alex, idea.id, { body: 'x', imagePaths: paths })
    const mine = await post(t.alex, idea.id, { body: 'fine' })
    const editBlank = await edit(t.alex, mine.json.id, { body: ' ' })
    expect(blank.json.error).toBe('Write something or add a photo.')
    expect(long.json.error).toBe('Keep it to 10,000 characters or fewer.')
    expect(many.json.error).toBe('Add up to 10 photos.')
    expect(editBlank.json.error).toBe('Write something or add a photo.')
    for (const r of [blank, long, many, editBlank]) expect(r.json.error).not.toMatch(/comment/i)
  })

  it('gives each photo a stable id of its own, apart from its changing address', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const path = await uploadFor(t.alex, idea, f.people.alex.id)
    const made = await post(t.alex, idea.id, { body: '', imagePaths: [path] })
    const [row] = await sql`select id from comment_images where comment_id = ${made.json.id}`
    const first = (await list(t.sam, idea.id)).json.comments.find((c: any) => c.id === made.json.id)
    const second = (await list(t.sam, idea.id)).json.comments.find((c: any) => c.id === made.json.id)
    expect(first.images[0].id).toBe(row.id)
    expect(second.images[0].id).toBe(row.id)
  })

  it('treats a repeated clientToken as the same post: 200, the same comment, no second row or mail', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const sent = captureMail()
    const clientToken = randomUUID()
    const first = await post(t.alex, idea.id, { body: 'Once only', clientToken })
    expect(first.status).toBe(201)
    await flushOutbox(100, new Date())
    const mails = sent.length
    const outbox = (await sql`select count(*)::int as n from email_outbox where kind = 'comment'`)[0].n
    expect(outbox).toBeGreaterThan(0)

    const again = await post(t.alex, idea.id, { body: 'Once only', clientToken })
    expect(again.status).toBe(200)
    expect(again.json.id).toBe(first.json.id)
    await flushOutbox(100, new Date())
    expect(sent.length).toBe(mails)
    expect((await sql`select count(*)::int as n from email_outbox where kind = 'comment'`)[0].n).toBe(outbox)
    expect((await sql`select count(*)::int as n from comments where idea_id = ${idea.id} and body = 'Once only'`)[0].n).toBe(1)
    expect((await sql`select count(*)::int as n from activity_log where idea_id = ${idea.id} and kind = 'comment_added'`)[0].n).toBe(1)
  })

  it('keeps tokens per author, ignores a missing one, refuses a malformed one, and survives two at once', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const clientToken = randomUUID()
    const a = await post(t.alex, idea.id, { body: 'a', clientToken })
    const s = await post(t.sam, idea.id, { body: 's', clientToken })
    expect([a.status, s.status]).toEqual([201, 201])
    expect(a.json.id).not.toBe(s.json.id)
    expect((await post(t.alex, idea.id, { body: 'x' })).status).toBe(201)
    expect((await post(t.alex, idea.id, { body: 'x' })).status).toBe(201)
    for (const bad of ['nope', 5, '']) expect((await post(t.alex, idea.id, { body: 'x', clientToken: bad })).status).toBe(400)

    const racing = randomUUID()
    const both = await Promise.all([post(t.alex, idea.id, { body: 'r', clientToken: racing }), post(t.alex, idea.id, { body: 'r', clientToken: racing })])
    expect(both.map((r) => r.status).sort()).toEqual([200, 201])
    expect(both[0].json.id).toBe(both[1].json.id)
    expect((await sql`select count(*)::int as n from comments where client_token = ${racing}`)[0].n).toBe(1)
  })

  it('gives back a deleted comment when its draft is posted again, without bringing it back', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const clientToken = randomUUID()
    const first = await post(t.alex, idea.id, { body: 'Gone', clientToken })
    expect(first.status).toBe(201)
    expect((await del(t.alex, first.json.id)).status).toBe(200)

    const again = await post(t.alex, idea.id, { body: 'Gone', clientToken })
    expect(again.status).toBe(200)
    expect(again.json.id).toBe(first.json.id)
    expect((await sql`select count(*)::int as n from comments where client_token = ${clientToken}`)[0].n).toBe(1)
    expect((await list(t.alex, idea.id)).json.comments.some((c: any) => c.id === first.json.id)).toBe(false)
  })

  it('does not hand back a comment from another idea for a reused token', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const clientToken = randomUUID()
    const first = await post(t.alex, f.ideas.scarfForPriya.id, { body: 'here', clientToken })
    const other = await post(t.alex, f.ideas.dollhouseForZoe.id, { body: 'there', clientToken })
    expect(first.status).toBe(201)
    expect(other.status).toBe(400)
  })

  it('lets a person opt out of an idea, be tagged, get one mail, and stay opted out', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    await sql`update idea_subscriptions set state = 'off' where idea_id = ${idea.id} and person_id = ${f.people.sam.id}`
    const mail = captureMail()
    const res = await post(t.dana, idea.id, { body: 'Sam, look', taggedIds: [f.people.sam.id] })
    expect(res.status).toBe(201)
    expect((await emailsFor(res.json.id)).filter((r) => r.person_id === f.people.sam.id)).toHaveLength(1)
    expect(mail.filter((m) => m.to === f.people.sam.email)).toHaveLength(1)
    expect(await sub(idea.id, f.people.sam.id)).toBe('off')
  })

  it('refuses the recipient another person’s photo path, and shows their own photo note as theirs', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.bootsForPriya
    const alexPath = await uploadFor(t.alex, idea, f.people.alex.id)
    expect((await post(t.priya, idea.id, { body: 'mine', imagePaths: [alexPath] })).status).toBe(400)
    const mine = await uploadFor(t.priya, idea, f.people.priya.id)
    const res = await post(t.priya, idea.id, { body: 'with a photo', imagePaths: [mine] })
    expect(res.status).toBe(201)
    const view = await list(t.priya, idea.id)
    const note = view.json.notes.find((n: any) => n.id === res.json.id)
    expect(note.mine).toBe(true)
    expect(note.images).toHaveLength(1)
    expect((await fetch(note.images[0].url)).status).toBe(200)
    expect(view.json.comments).toEqual([])
  })

  it('accepts exactly 10 photos and refuses 11', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const paths = await Promise.all(Array.from({ length: 11 }, () => uploadFor(t.alex, idea, f.people.alex.id)))
    expect((await post(t.alex, idea.id, { body: 'x', imagePaths: paths })).status).toBe(400)
    const ok = await post(t.alex, idea.id, { body: 'x', imagePaths: paths.slice(0, 10) })
    expect(ok.status).toBe(201)
    expect((await sql`select count(*)::int as n from comment_images where comment_id = ${ok.json.id}`)[0].n).toBe(10)
  })

  it('makes a photo path usable once, even by two requests at the same moment', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const path = await uploadFor(t.alex, idea, f.people.alex.id)
    const [a, b] = await Promise.all([
      post(t.alex, idea.id, { body: 'one', imagePaths: [path] }),
      post(t.alex, idea.id, { body: 'two', imagePaths: [path] }),
    ])
    expect([a.status, b.status].sort()).toEqual([201, 400])
    expect([a, b].find((r) => r.status === 400)!.json.error).toBe('Upload the photo again, then post.')
    expect((await sql`select count(*)::int as n from comment_images where storage_path = ${path}`)[0].n).toBe(1)
  })

  it('reports a storage outage as a server error, not as a bad upload', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const path = await uploadFor(t.alex, idea, f.people.alex.id)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const bucket = service.storage.from('comment-images')
    vi.spyOn(service.storage, 'from').mockReturnValue({ ...bucket, info: async () => ({ data: null, error: Object.assign(new Error('down'), { status: 503 }) }) } as never)
    expect((await post(t.alex, idea.id, { body: 'x', imagePaths: [path] })).status).toBe(500)
  })

  it('costs the recipient the same number of queries however many hidden comments there are', async () => {
    const f: Any = await christmasFixture()
    const priya = await personOf(f, 'priya')
    const idea = f.ideas.bootsForPriya
    const counted = async () => {
      let n = 0
      const db = new Proxy(sql, {
        apply(target, thisArg, args) {
          if (Array.isArray(args[0]) && 'raw' in args[0]) n++
          return Reflect.apply(target as never, thisArg, args)
        },
      })
      await Comment.visibleFor(priya, idea.id, db)
      return n
    }
    const few = await counted()
    for (let i = 0; i < 15; i++) {
      await sql`insert into comments (idea_id, author_id, body) values (${idea.id}, ${f.people[i % 2 ? 'alex' : 'sam'].id}, ${`hidden ${i}`})`
    }
    expect(few).toBeGreaterThan(0)
    expect(await counted()).toBe(few)
  })
})

describe('GET /api/ideas/:id/subscription', () => {
  it('reports the viewer’s state, and gives the recipient the standard 404 even on their own idea', async () => {
    const f: Any = await christmasFixture()
    const t = await tokens(f)
    const idea = f.ideas.scarfForPriya
    const get = (token: string | null, id: string) => call(token, 'GET', `/ideas/${id}/subscription`)
    expect((await get(t.alex, idea.id)).json).toEqual({ on: true })
    expect((await get(t.dana, idea.id)).json).toEqual({ on: false })
    await subscribe(t.dana, idea.id, { on: true })
    expect((await get(t.dana, idea.id)).json).toEqual({ on: true })
    const unknown = await get(t.priya, randomUUID())
    expect(unknown.status).toBe(404)
    for (const id of [f.ideas.bootsForPriya.id, idea.id]) expect(await get(t.priya, id)).toEqual(unknown)
    expect((await get(null, idea.id)).status).toBe(401)
  })
})
