import { randomUUID } from 'node:crypto'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { sql } from '../../server/db.js'
import { setClockForTest } from '../../server/clock.js'
import { setMailerForTest, type OutgoingMail } from '../../server/email/mailer.js'
import { unsubscribeUrl } from '../../server/email/unsubscribe.js'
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

// `unsubscribe` are real signed tokens of recipients, for their own ideas, ideas hidden from them (one of them later deleted), a digest and everything.
type Ids = { eventId: string; occurrenceId: string; pastOccurrenceId: string; ideaIds: string[]; random: string; unsubscribe: string[] }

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
  '/api/occurrences/:id/view': (ids) => [ids.occurrenceId, ids.pastOccurrenceId, ids.random].map((id) => `/api/occurrences/${id}/view`),
  '/api/ideas/:id': (ids) => [...ids.ideaIds, ids.random].map((id) => `/api/ideas/${id}`),
  '/api/ideas/:id/comments': ideaRoute('comments'),
  '/api/ideas/:id/taggable': ideaRoute('taggable'),
  '/api/ideas/:id/subscription': ideaRoute('subscription'),
  '/api/unsubscribe': (ids) => ids.unsubscribe.map((t) => `/api/unsubscribe?t=${t}`),
  // Cron's endpoint: a person's session is not its secret, so every viewer is refused.
  '/api/jobs/:name': () => ['/api/jobs/outbox', '/api/jobs/digests'],
}
const IDEA_TEMPLATES = ['/api/ideas/:id', '/api/ideas/:id/comments', '/api/ideas/:id/taggable', '/api/ideas/:id/subscription']
// These list the event's people, so a giver's name is allowed to appear in them.
const MEMBER_LISTINGS = new Set(['/api/events/:id', '/api/ideas/:id/taggable', '/api/contacts'])

describe('the route list', () => {
  it('names every GET route in app.routes, and nothing else', () => {
    // '/api/*' is the app-wide middleware (request timing), not a route.
    const served = [...new Set(app.routes.filter((r) => (r.method === 'GET' || r.method === 'ALL') && r.path !== '/api/*').map((r) => r.path))].sort()
    expect(served).toEqual(Object.keys(ROUTES).sort())
  })
})

type Resp = { template: string; status: number; headers: string; text: string }
type Snapshot = Map<string, Resp>

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// The local auth service sometimes answers 500 when it runs out of database connections under this
// much traffic, and requireViewer passes that on as a 500. Only a 500 is retried, and loudly; the
// retried answer is judged like any other, so a route that really fails still fails the sweep.
async function get(token: string | null, path: string, template: string): Promise<Resp> {
  for (let attempt = 1; ; attempt++) {
    const res = await app.request(path, { headers: token ? bearer(token) : {} })
    const headers = [...res.headers.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}: ${v}`).join('\n')
    const resp = { template, status: res.status, headers, text: await res.text() }
    if (resp.status !== 500 || attempt === 5) return resp
    console.warn(`GET ${path} answered 500 (attempt ${attempt}); retrying`)
    await sleep(1500 * attempt)
  }
}

async function snapshot(token: string | null, ids: Ids): Promise<Snapshot> {
  const jobs = Object.entries(ROUTES).flatMap(([template, paths]) => paths(ids).map((path) => ({ template, path })))
  const out: Snapshot = new Map()
  for (let i = 0; i < jobs.length; i += 6) {
    const chunk = jobs.slice(i, i + 6)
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
  pastOccurrenceId: string
  ids: Ids
  tokens: Record<string, string>
  viewers: string[]
  recipients: string[]
  reg: Reg
  // `own` are two ideas the recipient made that everyone has commented on and decided. `fresh` is a
  // third that nothing has happened to, and `pastOwn` the same in the past occurrence. A recipient
  // with no h1, h2 or pastHidden has no hidden ideas at all until the window gives them one.
  plan: Record<string, { actor: string; own: [string, string]; fresh: string; pastOwn: string; h1?: string; h2?: string; pastHidden?: string }>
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

// Everything that isn't hidden or unknown answers 200. A 401 or 500 (an auth hiccup, say) would
// otherwise leave a route unexamined without a failure.
function statusProblems(snap: Snapshot, viewerId: string, reg: Reg, random: string, alsoHidden: string[] = []): string[] {
  const hidden = new Set([...hiddenIdeaIds(viewerId, reg), ...alsoHidden])
  const ownerOf = new Map(reg.ideas.map((i) => [i.id, i.recipientId]))
  const bad: string[] = []
  for (const [path, r] of snap) {
    const idea = /^\/api\/ideas\/([^/]+)(?:\/(\w+))?$/.exec(path)
    const other = /^\/api\/(?:events|occurrences)\/([^/]+)/.exec(path)
    let expected = 200
    if (path.startsWith('/api/jobs/')) expected = 401
    else if (idea) {
      // A recipient has nothing to subscribe to, even on their own idea.
      if (idea[1] === random || hidden.has(idea[1]) || (idea[2] === 'subscription' && ownerOf.get(idea[1]) === viewerId)) expected = 404
    } else if (other && other[1] === random) expected = 404
    if (r.status !== expected) bad.push(`${path} -> ${r.status} (wanted ${expected}) ${r.text.slice(0, 80)}`)
  }
  return bad
}

// The past occurrence (2020-01-01) is read-only, which the sweep's setup and hidden activity would
// hit. Writes are made on a clock that starts in December 2019 and then runs at the real pace, so
// that occurrence is still open for them while every read sees the real date.
const WRITES_START = Date.UTC(2019, 11, 15, 15)
const STARTED = Date.now()

async function api(token: string, method: string, path: string, body?: unknown) {
  for (let attempt = 1; ; attempt++) {
    setClockForTest(() => new Date(WRITES_START + Date.now() - STARTED))
    let res: Response
    try {
      res = await app.request(`/api${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...bearer(token) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } finally {
      setClockForTest()
    }
    const text = await res.text()
    await backgroundSettled()
    // The same auth overload as in get(): a 500 is retried, loudly, and only a few times.
    if (res.status === 500 && attempt < 4) {
      console.warn(`${method} ${path} answered 500 (attempt ${attempt}); retrying`)
      await sleep(1500 * attempt)
      continue
    }
    if (res.status >= 300) throw new Error(`${method} ${path} -> ${res.status} ${text}`)
    return text ? JSON.parse(text) : {}
  }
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
const fileOf = (path: string) => path.split('/').pop()!

async function setup(build: typeof christmasFixture): Promise<World> {
  // Setup's mail and signals go nowhere: the live broadcast service is slow and proves nothing here.
  setSignalerForTest(async () => {})
  setMailerForTest(async () => ({ id: randomUUID() }))
  const f = await build()
  const [past] = await sql`insert into occurrences (event_id, date) values (${f.eventId}, '2020-01-01') returning id`
  const occurrences = [f.occurrenceId, past.id]

  // A recipient nobody has made an idea for, so the window's first hidden idea is really the first.
  const [late] = await sql`
    insert into people (name, email) values ('Late', ${`late-${randomUUID().slice(0, 8)}@example.test`}) returning id`
  await sql`
    insert into event_members (event_id, person_id, gets_gifts, participates)
    values (${f.eventId}, ${late.id}, true, true)`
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
  for (const id of [...viewers, out.id]) {
    // Creating the auth user can hit the same overload as above.
    for (let attempt = 1; !tokens[id]; attempt++) {
      try {
        tokens[id] = await tokenFor({ id })
      } catch (err) {
        if (attempt === 3) throw err
        console.warn(`tokenFor failed (attempt ${attempt}); retrying`)
        await sleep(1000)
      }
    }
  }
  const recipients = members.filter((m) => m.email && m.gets_gifts).map((m) => m.person_id as string)
  // Others take turns, so no one person hits the upload limit.
  const pool = viewers.filter((v) => !giverIds.has(v))
  let turn = 0
  const actorFor = (recipient: string) => {
    const others = pool.filter((v) => v !== recipient)
    return others[turn++ % others.length]
  }

  const idea = async (token: string, occurrence: string, recipient: string, title: string) =>
    (await api(token, 'POST', `/occurrences/${occurrence}/ideas`, { recipientId: recipient, title })).id as string
  const plan: World['plan'] = {}
  const untouched = new Set<string>()
  for (const r of recipients) {
    const actor = actorFor(r)
    const mine = (title: string, occurrence = f.occurrenceId) => idea(tokens[r], occurrence, r, title)
    const own: [string, string] = [await mine('First own idea'), await mine('Second own idea')]
    for (const id of own) await comment(tokens[r], id, 'A note from me.')
    const fresh = await mine('Own idea nobody has touched')
    const pastOwn = await mine('Past own idea nobody has touched', past.id)
    untouched.add(fresh).add(pastOwn)
    const p: World['plan'][string] = { actor, own, fresh, pastOwn }
    if (r !== late.id) {
      p.h1 = await idea(tokens[actor], f.occurrenceId, r, 'Someone else’s idea')
      p.h2 = await idea(tokens[actor], f.occurrenceId, r, 'An idea to delete')
      p.pastHidden = await idea(tokens[actor], past.id, r, 'Someone else’s past idea')
    }
    plan[r] = p
  }
  // Every other idea gets a photo comment from someone else, and a yes with the planted giver.
  const all = await sql`select id, recipient_id from ideas where occurrence_id in ${sql(occurrences)}`
  for (const i of all.filter((i) => !untouched.has(i.id))) {
    const actor = actorFor(i.recipient_id)
    await comment(tokens[actor], i.id, 'Talking about this one.')
    await api(tokens[actor], 'PUT', `/ideas/${i.id}/decision`, { decision: 'yes', giverIds: [gifts[i.recipient_id].id] })
  }

  // Marker strings go into every title and comment body.
  await sql`update ideas set title = title || ' mk-' || gen_random_uuid() where occurrence_id in ${sql(occurrences)}`
  await sql`
    update comments set body = body || ' mk-' || gen_random_uuid()
    where idea_id in (select id from ideas where occurrence_id in ${sql(occurrences)})`
  const marker = (s: string) => s.match(/mk-[0-9a-f-]{36}$/)![0]
  const ideas = await sql`select id, recipient_id, suggested_by, title from ideas where occurrence_id in ${sql(occurrences)}`
  const comments = await sql`
    select c.id, c.idea_id, c.author_id, c.body from comments c join ideas i on i.id = c.idea_id
    where i.occurrence_id in ${sql(occurrences)}`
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
          files: images.filter((m) => m.comment_id === c.id).map((m) => fileOf(m.storage_path)),
        })),
    })),
  }
  const people = await sql`select id, email, auth_user_id from people where id in ${sql(viewers)}`
  return {
    eventId: f.eventId,
    occurrenceId: f.occurrenceId,
    pastOccurrenceId: past.id,
    ids: {
      eventId: f.eventId,
      occurrenceId: f.occurrenceId,
      pastOccurrenceId: past.id,
      ideaIds: ideas.map((i) => i.id),
      random: randomUUID(),
      unsubscribe: recipients.flatMap((r) => {
        const p = plan[r]
        const scopes = [
          ...[p.own[0], p.h1, p.h2].flatMap((ideaId) => (ideaId ? [{ kind: 'idea' as const, ideaId }] : [])),
          { kind: 'digest' as const, eventId: f.eventId },
          { kind: 'all' as const },
        ]
        return scopes.map((scope) => new URL(unsubscribeUrl(r, scope)).searchParams.get('t')!)
      }),
    },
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

// Everything a participant who isn't the recipient might do, to ideas for `recipient`. Besides what
// shows up in responses, it flips the state a careless view might leak: an untouched own idea gets
// its first comment and its first decision, an own idea is marked no, the group order moves past
// own ideas, and a recipient with no hidden ideas gets their first.
async function hiddenActivity(w: World, recipient: string) {
  const { actor, own, fresh: untouched, pastOwn, h1, h2, pastHidden } = w.plan[recipient]
  const t = w.tokens[actor]
  const giver = w.reg.givers[recipient].id
  const tag = () => `act-${randomUUID()}`
  const m = { title: tag(), pastTitle: tag(), own: tag(), first: tag(), pastFirst: tag(), hidden: tag(), fresh: tag(), renamed: tag(), pastHidden: tag() }
  const fresh = (await api(t, 'POST', `/occurrences/${w.occurrenceId}/ideas`, { recipientId: recipient, title: m.title })).id as string
  const freshPast = (await api(t, 'POST', `/occurrences/${w.pastOccurrenceId}/ideas`, { recipientId: recipient, title: m.pastTitle })).id as string
  const made = [
    await comment(t, own[0], m.own),
    await comment(t, untouched, m.first),
    await comment(t, pastOwn, m.pastFirst),
    await comment(t, fresh, m.fresh),
    ...(h1 ? [await comment(t, h1, m.hidden)] : []),
    ...(pastHidden ? [await comment(t, pastHidden, m.pastHidden)] : []),
  ]
  await api(t, 'PUT', `/ideas/${fresh}/decision`, { decision: 'yes', giverIds: [giver] })
  await api(t, 'PUT', `/ideas/${untouched}/decision`, { decision: 'yes', giverIds: [giver] })
  await api(t, 'PUT', `/ideas/${pastOwn}/decision`, { decision: 'yes', giverIds: [giver] })
  if (pastHidden) await api(t, 'PUT', `/ideas/${pastHidden}/decision`, { decision: 'no' })
  await api(t, 'PUT', `/ideas/${own[0]}/decision`, { decision: 'no' })
  // The group order moves one own idea past another, and a hidden one past a new one.
  await api(t, 'POST', `/ideas/${own[1]}/move`, { beforeId: own[0] })
  const target = h1 ?? fresh
  await api(t, 'POST', `/ideas/${target}/move`, { beforeId: own[1] })
  await api(t, 'PATCH', `/ideas/${target}`, { title: m.renamed })
  if (h2) await api(t, 'DELETE', `/ideas/${h2}`)
  await api(t, 'PUT', `/ideas/${target}/subscription`, { on: false })
  await api(t, 'PUT', `/ideas/${target}/subscription`, { on: true })
  const files = await sql`select storage_path from comment_images where comment_id in ${sql(made.map((c) => c.id))}`
  return {
    fresh,
    freshPast,
    markers: [
      ...Object.values(m),
      fresh,
      freshPast,
      ...made.map((c) => c.id as string),
      ...files.map((r) => fileOf(r.storage_path)),
    ],
  }
}

const outboxOf = (personId: string) =>
  sql`select id, kind, dedupe_key, payload, sent_at, attempts, updated_at from email_outbox where person_id = ${personId} order by id`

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
    const views: Record<string, string> = {}
    for (const v of w.viewers) {
      const snap = await snapshot(w.tokens[v], w.ids)
      texts[v] = [...snap.values()].map((r) => `${r.text}\n${r.headers}`).join('\n')
      views[v] = [...snap.values()].filter((r) => r.template === '/api/occurrences/:id/view').map((r) => r.text).join('\n')
      expect(statusProblems(snap, v, w.reg, w.ids.random)).toEqual([])
      expect(leaks(snap, v, w.reg)).toEqual([])
      expect(hiddenMismatches(snap, hiddenIdeaIds(v, w.reg), w.ids.random)).toEqual([])
    }
    for (const r of w.recipients) expect(hiddenFrom(r, w.reg).markers.length).toBeGreaterThan(0)

    // The markers are really in the data: each shows up for someone it isn't hidden from.
    const everything = [
      ...w.reg.ideas.flatMap((i) => [i.title, i.id, ...i.comments.flatMap((c) => [c.marker, c.id, ...c.files])]),
    ]
    for (const marker of everything) {
      const seenBy = w.viewers.filter((v) => texts[v].includes(marker))
      const hidden = (v: string) => hiddenFrom(v, w.reg).markers.includes(marker)
      expect(seenBy.filter((v) => !hidden(v)), `marker ${marker} is never visible to anyone`).not.toEqual([])
    }
    // Givers must reach the event view itself (the people lists don't count), for people other than the recipient.
    for (const [recipient, giver] of Object.entries(w.reg.givers)) {
      const seenBy = w.viewers.filter((v) => v !== recipient && views[v].includes(giver.name))
      expect(seenBy, `giver ${giver.name} never shows in the event view`).not.toEqual([])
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

  it('leaves every recipient’s responses, mail and signals untouched by hidden activity', async () => {
    for (const r of w.recipients) {
      const token = w.tokens[r]
      // Every idea for this recipient, and one for somebody else if there is one. It is another
      // recipient's own idea, picked by plan: hiddenActivity deletes each recipient's h2 in turn, and
      // an idea picked by table order could be one of those already gone, which answers 404.
      const other = w.recipients.find((o) => o !== r)
      const ids = {
        ...w.ids,
        ideaIds: [...w.reg.ideas.filter((i) => i.recipientId === r).map((i) => i.id), ...(other ? [w.plan[other].own[0]] : [])],
      }
      const before = await snapshot(token, ids)
      const outboxBefore = await outboxOf(r)
      const signals: SignalMessage[] = []
      setSignalerForTest(async (m) => void signals.push(...m))
      const mail: OutgoingMail[] = []
      setMailerForTest(async (m) => {
        mail.push(m)
        return { id: randomUUID() }
      })
      const act = await hiddenActivity(w, r)
      await backgroundSettled()
      const hiddenSignals = [...signals]
      const after = await snapshot(token, ids)

      expect(before.size).toBeGreaterThan(0)
      expect([...after.keys()]).toEqual([...before.keys()])
      const changed = [...before.keys()].filter((k) => JSON.stringify(comparable(before.get(k)!)) !== JSON.stringify(comparable(after.get(k)!)))
      expect(changed).toEqual([])

      expect(statusProblems(before, r, w.reg, w.ids.random)).toEqual([])
      expect(statusProblems(after, r, w.reg, w.ids.random)).toEqual([])
      expect(leaks(before, r, w.reg)).toEqual([])
      expect(leaks(after, r, w.reg, act.markers)).toEqual([])
      // The deleted idea is among the hidden ones in both, as are the ones created in between.
      const hidden = hiddenIdeaIds(r, w.reg)
      expect(hiddenMismatches(before, hidden, w.ids.random)).toEqual([])
      expect(hiddenMismatches(after, hidden, w.ids.random)).toEqual([])
      const fresh = [act.fresh, act.freshPast]
      const extra = await snapshot(token, { ...w.ids, ideaIds: fresh })
      expect(statusProblems(extra, r, w.reg, w.ids.random, fresh)).toEqual([])
      expect(hiddenMismatches(new Map([...after, ...extra]), fresh, w.ids.random)).toEqual([])

      expect(hiddenSignals.length, 'the activity signalled nobody, so the capture proves nothing').toBeGreaterThan(0)
      expect(hiddenSignals.filter((s) => s.topic === w.topics[r])).toEqual([])
      expect(mail.filter((m) => m.to === w.emails[r])).toEqual([])
      expect(await outboxOf(r)).toEqual(outboxBefore)

      // Control: something the recipient may see does reach their topic, so the checks above can fail.
      const { own } = w.plan[r]
      await api(token, 'POST', `/ideas/${own[1]}/move`, { beforeId: own[0] })
      await backgroundSettled()
      expect(signals.slice(hiddenSignals.length).filter((s) => s.topic === w.topics[r])).not.toEqual([])
      setSignalerForTest()
      setMailerForTest(null)
    }
  }, setupTimeout)

  it('gives people outside the event the same 404 for real ids as for random ones', async () => {
    const token = w.tokens[w.outsider]
    const snap = await snapshot(token, w.ids)
    const randomOf = (template: string) => snap.get(template.replace(':id', w.ids.random))!
    const real = [
      ['/api/events/:id', w.ids.eventId],
      ['/api/occurrences/:id/view', w.ids.occurrenceId],
      ['/api/occurrences/:id/view', w.ids.pastOccurrenceId],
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
    const everything = [...snap.values()].map((r) => `${r.text}\n${r.headers}`).join('\n')
    for (const i of w.reg.ideas) {
      for (const marker of [i.title, i.id, ...i.comments.flatMap((c) => [c.marker, c.id, ...c.files])]) expect(everything).not.toContain(marker)
    }
    for (const g of Object.values(w.reg.givers)) expect(everything).not.toContain(g.name)
  }, setupTimeout)
})
