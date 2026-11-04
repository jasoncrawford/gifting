import { randomUUID } from 'node:crypto'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { sql } from '../../server/db.js'
import { setMailerForTest, type OutgoingMail } from '../../server/email/mailer.js'
import { setSignalerForTest, type SignalMessage } from '../../server/realtime/signal.js'
import { service } from '../../server/supabase.js'
import { bearer, tokenFor } from './helpers/auth.js'
import { birthdayFixture, christmasFixture, mothersDayFixture } from './helpers/fixtures.js'

// The secrecy sweep. Every GET route is called as every participant of all three worked examples,
// with hidden titles, comment bodies, givers, idea ids and photo file names planted in the data.
// A marker that turns up in a response a person shouldn't see is a leak. The sweep also checks that
// hidden activity changes nothing a recipient can read, and that outsiders learn nothing.

afterEach(() => {
  setSignalerForTest()
  setMailerForTest(null)
})

type Ids = { eventId: string; occurrenceId: string; ideaIds: string[]; random: string }

const ideaRoute = (leaf: string) => (ids: Ids) => [...ids.ideaIds, ids.random].map((id) => `/api/ideas/${id}/${leaf}`)

// Every GET route the app has, mapped to the concrete paths to call. A new GET route must be added
// here, and the route-list test fails until it is.
const ROUTES: Record<string, (ids: Ids) => string[]> = {
  '/api/health': () => ['/api/health'],
  '/api/account': () => ['/api/account'],
  '/api/events': () => ['/api/events', '/api/events?scope=upcoming', '/api/events?scope=past'],
  '/api/events/:id': (ids) => [`/api/events/${ids.eventId}`, `/api/events/${ids.random}`],
  '/api/contacts': () => ['/api/contacts'],
  '/api/suggestions': () => ['/api/suggestions'],
  '/api/occurrences/:id/view': (ids) => [`/api/occurrences/${ids.occurrenceId}/view`, `/api/occurrences/${ids.random}/view`],
  '/api/ideas/:id/comments': ideaRoute('comments'),
  '/api/ideas/:id/taggable': ideaRoute('taggable'),
  '/api/ideas/:id/subscription': ideaRoute('subscription'),
}
const IDEA_TEMPLATES = ['/api/ideas/:id/comments', '/api/ideas/:id/taggable', '/api/ideas/:id/subscription']
// These list the event's people, so a giver's name is allowed to appear in them.
const MEMBER_LISTINGS = new Set(['/api/events/:id', '/api/ideas/:id/taggable', '/api/contacts'])

describe('the route list', () => {
  it('names every GET route in app.routes, and nothing else', () => {
    const served = [...new Set(app.routes.filter((r) => r.method === 'GET' || r.method === 'ALL').map((r) => r.path))].sort()
    expect(served).toEqual(Object.keys(ROUTES).sort())
  })
})

type Resp = { template: string; status: number; headers: string; text: string }
type Snapshot = Map<string, Resp>

async function get(token: string | null, path: string, template: string): Promise<Resp> {
  const res = await app.request(path, { headers: token ? bearer(token) : {} })
  const headers = [...res.headers.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}: ${v}`).join('\n')
  return { template, status: res.status, headers, text: await res.text() }
}

async function snapshot(token: string | null, ids: Ids): Promise<Snapshot> {
  const jobs = Object.entries(ROUTES).flatMap(([template, paths]) => paths(ids).map((path) => ({ template, path })))
  const out: Snapshot = new Map()
  for (let i = 0; i < jobs.length; i += 10) {
    const chunk = jobs.slice(i, i + 10)
    const got = await Promise.all(chunk.map((j) => get(token, j.path, j.template)))
    chunk.forEach((j, n) => out.set(j.path, got[n]))
  }
  return out
}

// Signed URLs carry a fresh token each time, so those responses are compared without it (and
// without the length it contributes to).
function comparable(r: Resp): Resp {
  if (!r.text.includes('token=')) return r
  return {
    ...r,
    headers: r.headers.split('\n').filter((h) => !h.startsWith('content-length:')).join('\n'),
    text: r.text.replace(/[?&]token=[^&"\\]*/g, ''),
  }
}

type Reg = {
  // One giver for each recipient, who is a giver only on ideas for that recipient.
  givers: Record<string, { id: string; name: string }>
  ideas: {
    id: string
    recipientId: string
    suggestedBy: string
    title: string
    comments: { id: string; authorId: string; marker: string; files: string[] }[]
  }[]
}

type World = {
  eventId: string
  occurrenceId: string
  ids: Ids
  tokens: Record<string, string>
  viewers: string[]
  recipients: string[]
  reg: Reg
  plan: Record<string, { actor: string; own: string; h1: string; h2: string }>
  outsider: string
  topics: Record<string, string>
  emails: Record<string, string>
}

const isOwn = (i: { recipientId: string; suggestedBy: string }) => i.recipientId === i.suggestedBy

// What `viewerId` must never see anywhere. Givers are listed apart because the event's people lists
// legitimately name them.
function hiddenFrom(viewerId: string, reg: Reg): { markers: string[]; givers: string[] } {
  const markers: string[] = []
  const givers: string[] = []
  for (const idea of reg.ideas.filter((i) => i.recipientId === viewerId)) {
    if (!isOwn(idea)) markers.push(idea.title, idea.id)
    for (const c of idea.comments) {
      if (isOwn(idea) && c.authorId === viewerId) continue
      markers.push(c.marker, c.id, ...c.files)
    }
    givers.push(reg.givers[viewerId].name, reg.givers[viewerId].id)
  }
  return { markers, givers }
}

const hiddenIdeaIds = (viewerId: string, reg: Reg) =>
  reg.ideas.filter((i) => i.recipientId === viewerId && !isOwn(i)).map((i) => i.id)

function leaks(snap: Snapshot, viewerId: string, reg: Reg, extra: string[] = []): string[] {
  const { markers, givers } = hiddenFrom(viewerId, reg)
  const found: string[] = []
  for (const [path, r] of snap) {
    const haystack = `${r.text}\n${r.headers}`
    for (const m of [...markers, ...extra]) if (haystack.includes(m)) found.push(`${path} shows ${m}`)
    if (!MEMBER_LISTINGS.has(r.template)) for (const g of givers) if (haystack.includes(g)) found.push(`${path} shows giver ${g}`)
  }
  return found
}

// A hidden idea's routes answer exactly as an id that doesn't exist does.
function hiddenMismatches(snap: Snapshot, ids: string[], random: string): string[] {
  const bad: string[] = []
  for (const template of IDEA_TEMPLATES) {
    const path = (id: string) => template.replace(':id', id)
    const rand = snap.get(path(random))!
    for (const id of ids) {
      const r = snap.get(path(id))!
      if (r.status !== 404 || r.status !== rand.status || r.headers !== rand.headers || r.text !== rand.text) {
        bad.push(`${path(id)} -> ${r.status} ${r.text}`)
      }
    }
  }
  return bad
}

async function api(token: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...bearer(token) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  await backgroundSettled()
  if (res.status >= 300) throw new Error(`${method} ${path} -> ${res.status} ${text}`)
  return text ? JSON.parse(text) : {}
}

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
async function photo(token: string, ideaId: string): Promise<string> {
  const up = await api(token, 'POST', '/uploads', { ideaId, contentType: 'image/png', size: PNG.length })
  const put = await service.storage.from('comment-images').uploadToSignedUrl(up.path, up.token, new Blob([PNG], { type: 'image/png' }))
  expect(put.error).toBeNull()
  return up.path
}
async function comment(token: string, ideaId: string, body: string) {
  const imagePaths = [await photo(token, ideaId)]
  return api(token, 'POST', `/ideas/${ideaId}/comments`, { body, imagePaths })
}

async function setup(build: typeof christmasFixture): Promise<World> {
  // Setup's mail and signals go nowhere: the live broadcast service is slow and proves nothing here.
  setSignalerForTest(async () => {})
  setMailerForTest(async () => ({ id: randomUUID() }))
  const f = await build()
  const recipientRows = await sql`select person_id from event_members where event_id = ${f.eventId} and gets_gifts`
  const gifts: Record<string, { id: string; name: string }> = {}
  for (const { person_id } of recipientRows) {
    const [g] = await sql`
      insert into people (name, email) values (${`Gifter mk-${randomUUID()}`}, ${`gifter-${randomUUID().slice(0, 8)}@example.test`})
      returning id, name`
    await sql`
      insert into event_members (event_id, person_id, gets_gifts, participates)
      values (${f.eventId}, ${g.id}, false, true)`
    gifts[person_id] = { id: g.id, name: g.name }
  }
  const giverIds = new Set(Object.values(gifts).map((g) => g.id))
  const [out] = await sql`
    insert into people (name, email) values ('Outsider', ${`outsider-${randomUUID().slice(0, 8)}@example.test`}) returning id`

  const members = await sql`
    select m.person_id, m.gets_gifts, p.email, p.auth_user_id from event_members m join people p on p.id = m.person_id
    where m.event_id = ${f.eventId} and m.participates`
  // Every participant is a viewer, but only one of the givers: the others are only there to be named.
  const viewers: string[] = members.filter((m) => m.email && (!giverIds.has(m.person_id) || m.person_id === [...giverIds][0])).map((m) => m.person_id)
  const tokens: Record<string, string> = {}
  for (const id of [...viewers, out.id]) tokens[id] = await tokenFor({ id })
  const recipients = members.filter((m) => m.email && m.gets_gifts).map((m) => m.person_id as string)
  const actorFor = (recipient: string) => viewers.find((v) => v !== recipient && !giverIds.has(v))!

  const idea = async (token: string, recipient: string, title: string) =>
    (await api(token, 'POST', `/occurrences/${f.occurrenceId}/ideas`, { recipientId: recipient, title })).id as string
  const plan: World['plan'] = {}
  for (const r of recipients) {
    const actor = actorFor(r)
    const own = await idea(tokens[r], r, 'My own idea')
    await comment(tokens[r], own, 'A note from me.')
    plan[r] = { actor, own, h1: await idea(tokens[actor], r, 'Someone else’s idea'), h2: await idea(tokens[actor], r, 'An idea to delete') }
  }
  // Every idea gets a photo comment from someone else, and a yes with the planted giver.
  const all = await sql`select id, recipient_id from ideas where occurrence_id = ${f.occurrenceId}`
  for (const i of all) {
    const actor = actorFor(i.recipient_id)
    await comment(tokens[actor], i.id, 'Talking about this one.')
    await api(tokens[actor], 'PUT', `/ideas/${i.id}/decision`, { decision: 'yes', giverIds: [gifts[i.recipient_id].id] })
  }

  // Marker strings go into every title and comment body.
  await sql`update ideas set title = title || ' mk-' || gen_random_uuid() where occurrence_id = ${f.occurrenceId}`
  await sql`
    update comments set body = body || ' mk-' || gen_random_uuid()
    where idea_id in (select id from ideas where occurrence_id = ${f.occurrenceId})`
  const marker = (s: string) => s.match(/mk-[0-9a-f-]{36}$/)![0]
  const ideas = await sql`select id, recipient_id, suggested_by, title from ideas where occurrence_id = ${f.occurrenceId}`
  const comments = await sql`
    select c.id, c.idea_id, c.author_id, c.body from comments c join ideas i on i.id = c.idea_id
    where i.occurrence_id = ${f.occurrenceId}`
  const images = await sql`
    select comment_id, storage_path from comment_images
    where comment_id in ${sql(comments.map((c) => c.id))}`
  const reg: Reg = {
    givers: Object.fromEntries(Object.entries(gifts).map(([r, g]) => [r, { id: g.id, name: marker(g.name) }])),
    ideas: ideas.map((i) => ({
      id: i.id,
      recipientId: i.recipient_id,
      suggestedBy: i.suggested_by,
      title: marker(i.title),
      comments: comments
        .filter((c) => c.idea_id === i.id)
        .map((c) => ({
          id: c.id,
          authorId: c.author_id,
          marker: marker(c.body),
          files: images.filter((m) => m.comment_id === c.id).map((m) => (m.storage_path as string).split('/').pop()!),
        })),
    })),
  }
  const people = await sql`select id, email, auth_user_id from people where id in ${sql(viewers)}`
  return {
    eventId: f.eventId,
    occurrenceId: f.occurrenceId,
    ids: { eventId: f.eventId, occurrenceId: f.occurrenceId, ideaIds: ideas.map((i) => i.id), random: randomUUID() },
    tokens,
    viewers,
    recipients,
    reg,
    plan,
    outsider: out.id,
    topics: Object.fromEntries(people.map((p) => [p.id, `user:${p.auth_user_id}`])),
    emails: Object.fromEntries(people.map((p) => [p.id, p.email])),
  }
}

// Everything a participant who isn't the recipient might do, to ideas for `recipient`.
async function hiddenActivity(w: World, recipient: string) {
  const { actor, own, h1, h2 } = w.plan[recipient]
  const t = w.tokens[actor]
  const tag = () => `act-${randomUUID()}`
  const m = { title: tag(), own: tag(), hidden: tag(), fresh: tag(), renamed: tag() }
  const fresh = (await api(t, 'POST', `/occurrences/${w.occurrenceId}/ideas`, { recipientId: recipient, title: m.title })).id as string
  const onOwn = await comment(t, own, m.own)
  const onHidden = await comment(t, h1, m.hidden)
  const onFresh = await comment(t, fresh, m.fresh)
  await api(t, 'PUT', `/ideas/${fresh}/decision`, { decision: 'yes', giverIds: [w.reg.givers[recipient].id] })
  await api(t, 'PUT', `/ideas/${own}/decision`, { decision: 'no' })
  await api(t, 'POST', `/ideas/${h1}/move`, { beforeId: fresh })
  await api(t, 'PATCH', `/ideas/${h1}`, { title: m.renamed })
  await api(t, 'DELETE', `/ideas/${h2}`)
  await api(t, 'PUT', `/ideas/${h1}/subscription`, { on: false })
  await api(t, 'PUT', `/ideas/${h1}/subscription`, { on: true })
  const files = await sql`select storage_path from comment_images where comment_id in ${sql([onOwn.id, onHidden.id, onFresh.id])}`
  return {
    fresh,
    markers: [...Object.values(m), fresh, onOwn.id, onHidden.id, onFresh.id, ...files.map((r) => (r.storage_path as string).split('/').pop()!)],
  }
}

const FIXTURES = [
  ['christmas', christmasFixture],
  ['birthday', birthdayFixture],
  ['mothers day', mothersDayFixture],
] as const

describe.each(FIXTURES)('secrecy sweep: %s', (_name, build) => {
  let w: World
  const setupTimeout = 300_000
  beforeAll(async () => {
    w = await setup(build as typeof christmasFixture)
  }, setupTimeout)

  it('shows each participant nothing hidden from them, and hidden ideas answer as unknown ones', async () => {
    const texts: Record<string, string> = {}
    for (const v of w.viewers) {
      const snap = await snapshot(w.tokens[v], w.ids)
      texts[v] = [...snap.values()].map((r) => `${r.text}\n${r.headers}`).join('\n')
      expect(leaks(snap, v, w.reg)).toEqual([])
      expect(hiddenMismatches(snap, hiddenIdeaIds(v, w.reg), w.ids.random)).toEqual([])
      expect(snap.get(`/api/events/${w.ids.random}`)!.status).toBe(404)
    }
    for (const r of w.recipients) expect(hiddenFrom(r, w.reg).markers.length).toBeGreaterThan(0)

    // The markers are really in the data: each shows up for someone it isn't hidden from.
    const everything = [
      ...w.reg.ideas.flatMap((i) => [i.title, i.id, ...i.comments.flatMap((c) => [c.marker, c.id, ...c.files])]),
      ...Object.values(w.reg.givers).map((g) => g.name),
    ]
    for (const marker of everything) {
      const seenBy = w.viewers.filter((v) => texts[v].includes(marker))
      const hidden = (v: string) => [...hiddenFrom(v, w.reg).markers, ...hiddenFrom(v, w.reg).givers].includes(marker)
      expect(seenBy.filter((v) => !hidden(v)), `marker ${marker} is never visible to anyone`).not.toEqual([])
    }
    // Recipients still read their own ideas and notes.
    for (const r of w.recipients) {
      const own = w.reg.ideas.filter((i) => i.recipientId === r && isOwn(i))
      for (const i of own) {
        expect(texts[r]).toContain(i.title)
        for (const c of i.comments.filter((c) => c.authorId === r)) expect(texts[r]).toContain(c.marker)
      }
    }
  }, setupTimeout)

  it('leaves every recipient’s responses and signals untouched by hidden activity', async () => {
    for (const r of w.recipients) {
      const token = w.tokens[r]
      // Every idea for this recipient, and one for somebody else if there is one.
      const ids = {
        ...w.ids,
        ideaIds: [...w.reg.ideas.filter((i) => i.recipientId === r).map((i) => i.id), ...w.reg.ideas.filter((i) => i.recipientId !== r).slice(0, 1).map((i) => i.id)],
      }
      const before = await snapshot(token, ids)
      const signals: SignalMessage[] = []
      setSignalerForTest(async (m) => void signals.push(...m))
      const mail: OutgoingMail[] = []
      setMailerForTest(async (m) => {
        mail.push(m)
        return { id: randomUUID() }
      })
      const act = await hiddenActivity(w, r)
      await backgroundSettled()
      setSignalerForTest()
      setMailerForTest(null)
      const after = await snapshot(token, ids)

      expect(before.size).toBeGreaterThan(0)
      expect([...after.keys()]).toEqual([...before.keys()])
      const changed = [...before.keys()].filter((k) => JSON.stringify(comparable(before.get(k)!)) !== JSON.stringify(comparable(after.get(k)!)))
      expect(changed).toEqual([])

      expect(leaks(before, r, w.reg)).toEqual([])
      expect(leaks(after, r, w.reg, act.markers)).toEqual([])
      // The deleted idea is among the hidden ones in both, as is the one created in between.
      const hidden = [...hiddenIdeaIds(r, w.reg), w.plan[r].h1, w.plan[r].h2]
      expect(hiddenMismatches(before, hidden, w.ids.random)).toEqual([])
      expect(hiddenMismatches(after, hidden, w.ids.random)).toEqual([])
      const extra = await snapshot(token, { ...w.ids, ideaIds: [act.fresh] })
      expect(hiddenMismatches(new Map([...after, ...extra]), [act.fresh], w.ids.random)).toEqual([])

      expect(signals.length, 'the activity signalled nobody, so the capture proves nothing').toBeGreaterThan(0)
      expect(signals.filter((s) => s.topic === w.topics[r])).toEqual([])
      expect(mail.filter((m) => m.to === w.emails[r])).toEqual([])
    }
  }, setupTimeout)

  it('gives people outside the event the same 404 for real ids as for random ones', async () => {
    const token = w.tokens[w.outsider]
    const snap = await snapshot(token, w.ids)
    const randomOf = (template: string) => snap.get(template.replace(':id', w.ids.random))!
    const real = [
      ['/api/events/:id', w.ids.eventId],
      ['/api/occurrences/:id/view', w.ids.occurrenceId],
      ...IDEA_TEMPLATES.flatMap((t) => w.ids.ideaIds.map((id) => [t, id])),
    ]
    for (const [template, id] of real) {
      const r = snap.get(template.replace(':id', id))!
      const rand = randomOf(template)
      expect(r.status, template).toBe(404)
      expect({ status: r.status, headers: r.headers, text: r.text }, `${template} for ${id}`).toEqual({
        status: rand.status,
        headers: rand.headers,
        text: rand.text,
      })
    }
    const everything = [...snap.values()].map((r) => r.text).join('\n')
    for (const i of w.reg.ideas) expect(everything).not.toContain(i.title)
    for (const g of Object.values(w.reg.givers)) expect(everything).not.toContain(g.name)
  }, setupTimeout)
})
