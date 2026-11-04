import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../server/app.js'
import { setClockForTest } from '../../server/clock.js'
import { sql } from '../../server/db.js'
import { clearTestMail, setMailerForTest } from '../../server/email/mailer.js'
import { RateLimit } from '../../server/models/rate-limit.js'
import { bearer, tokenFor } from './helpers/auth.js'

vi.setConfig({ testTimeout: 30_000 })

const NOW = new Date('2026-11-04T12:00:00Z')
const uniq = () => randomUUID().slice(0, 8)
const addr = (tag = 'p') => `${tag}-${uniq()}@example.test`

type Actor = { id: string; name: string; email: string; token: string }

// A person with an account: a real signed-in token by the email-link path.
async function actor(name = 'Pat'): Promise<Actor> {
  const email = addr(name.toLowerCase())
  const [row] = await sql`insert into people (name, email) values (${name}, ${email}) returning id`
  return { id: row.id, name, email, token: await tokenFor({ id: row.id as string }) }
}

async function call(who: Actor | null, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(who ? bearer(who.token) : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, text, json }
}

const invitations = async (eventId: string) =>
  sql`select o.*, p.email from email_outbox o join people p on p.id = o.person_id
      where o.kind = 'invitation' and o.dedupe_key like ${`invitation:${eventId}:%`}`
const memberRow = async (eventId: string, personId: string) =>
  (await sql`select * from event_members where event_id = ${eventId} and person_id = ${personId}`)[0]

// Alex (creator) with Ben (participant) and Zoe (gets gifts, no email), made through the API.
async function christmas() {
  const alex = await actor('Alex')
  const ben = await actor('Ben')
  const res = await call(alex, 'POST', '/events', {
    kind: 'christmas',
    people: [
      { name: 'Ben', email: ben.email, getsGifts: true, participates: true },
      { name: 'Zoe', getsGifts: true, participates: false },
    ],
  })
  expect(res.status).toBe(201)
  const eventId = res.json.id as string
  const [zoe] = await sql`
    select p.id from event_members m join people p on p.id = m.person_id
    where m.event_id = ${eventId} and p.name = 'Zoe'`
  return { alex, ben, eventId, occurrenceId: res.json.occurrenceId as string, zoeId: zoe.id as string }
}

beforeEach(async () => {
  setClockForTest(() => NOW)
  setMailerForTest(null)
  await clearTestMail()
})
afterEach(() => {
  setClockForTest()
  setMailerForTest(null)
})

describe('creating an event', () => {
  it('adds the creator, makes the first occurrence and invites each other participant once', async () => {
    const { alex, ben, eventId, occurrenceId, zoeId } = await christmas()

    const [occ] = await sql`select * from occurrences where event_id = ${eventId}`
    expect(occ.id).toBe(occurrenceId)
    expect(occ.date).toBe('2026-12-25')
    expect(await memberRow(eventId, alex.id)).toMatchObject({ participates: true, gets_gifts: false })
    expect(await memberRow(eventId, ben.id)).toMatchObject({ participates: true, gets_gifts: true })
    expect(await memberRow(eventId, zoeId)).toMatchObject({ participates: false, gets_gifts: true })

    const sent = await invitations(eventId)
    expect(sent.map((r) => r.email)).toEqual([ben.email])
    expect(sent[0].dedupe_key).toBe(`invitation:${eventId}:${ben.id}`)
    // IDs only: nothing to read in the queue but where to look.
    expect(Object.values(sent[0].payload).every((v) => typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v))).toBe(true)

    const [logged] = await sql`select * from activity_log where event_id = ${eventId} and kind = 'event_created'`
    expect(logged.actor_id).toBe(alex.id)
  })

  it('takes a known holiday\'s date and rule from the calendar, not the client', async () => {
    const alex = await actor('Alex')
    const res = await call(alex, 'POST', '/events', { kind: 'mothers_day', date: '2030-01-01', title: 'Mum' })
    expect(res.status).toBe(201)
    const [ev] = await sql`select * from events where id = ${res.json.id}`
    expect(ev.recurrence).toEqual({ type: 'nth_weekday', month: 5, weekday: 0, n: 2 })
    expect((await sql`select date from occurrences where event_id = ${ev.id}`)[0].date).toBe('2027-05-09')
  })

  it('needs a date for a birthday, repeating yearly, and refuses a past one', async () => {
    const alex = await actor('Alex')
    expect((await call(alex, 'POST', '/events', { kind: 'birthday', title: "Theo's birthday" })).status).toBe(400)
    expect((await call(alex, 'POST', '/events', { kind: 'birthday', title: 'x', date: '2026-11-03' })).status).toBe(400)
    expect((await call(alex, 'POST', '/events', { kind: 'birthday', title: 'x', date: '2027-02-30' })).status).toBe(400)
    const ok = await call(alex, 'POST', '/events', { kind: 'birthday', title: "Theo's birthday", date: '2027-03-14' })
    expect(ok.status).toBe(201)
    const [ev] = await sql`select recurrence from events where id = ${ok.json.id}`
    expect(ev.recurrence).toEqual({ type: 'fixed', month: 3, day: 14 })
    const one = await call(alex, 'POST', '/events', { kind: 'one_time', title: 'Party', date: '2027-03-14' })
    expect((await sql`select recurrence from events where id = ${one.json.id}`)[0].recurrence).toEqual({ type: 'none' })
  })

  it('rejects a participant with no email, and makes nothing', async () => {
    const alex = await actor('Alex')
    const title = `Nothing ${uniq()}`
    const res = await call(alex, 'POST', '/events', {
      kind: 'one_time', title, date: '2027-03-14', people: [{ name: 'Zoe', getsGifts: true, participates: true }],
    })
    expect(res.status).toBe(400)
    expect(await sql`select 1 from events where title = ${title}`).toHaveLength(0)
  })

  it('rejects a person with both toggles off', async () => {
    const alex = await actor('Alex')
    const res = await call(alex, 'POST', '/events', {
      kind: 'christmas', people: [{ name: 'Zoe', email: addr(), getsGifts: false, participates: false }],
    })
    expect(res.status).toBe(400)
  })

  it('combines a person listed twice, and the creator listed as a recipient', async () => {
    const alex = await actor('Alex')
    const ben = await actor('Ben')
    const res = await call(alex, 'POST', '/events', {
      kind: 'christmas',
      people: [
        { name: 'Alex', email: alex.email, getsGifts: true, participates: false },
        { name: 'Ben', email: ben.email, getsGifts: true },
        { name: 'Ben', email: ben.email.toUpperCase(), participates: true },
      ],
    })
    expect(res.status).toBe(201)
    expect(await memberRow(res.json.id, alex.id)).toMatchObject({ gets_gifts: true, participates: true })
    expect(await memberRow(res.json.id, ben.id)).toMatchObject({ gets_gifts: true, participates: true })
    expect(await invitations(res.json.id)).toHaveLength(1)
  })

  it('shows the existing person\'s name when the address already belongs to someone', async () => {
    const alex = await actor('Alex')
    const ben = await actor('Ben')
    const res = await call(alex, 'POST', '/events', {
      kind: 'christmas', people: [{ name: 'Benny typed this', email: ben.email, participates: true }],
    })
    const detail = await call(alex, 'GET', `/events/${res.json.id}`)
    expect(detail.json.members.map((m: any) => m.person.name).sort()).toEqual(['Alex', 'Ben'])
  })

  it('requires sign-in', async () => {
    expect((await call(null, 'POST', '/events', { kind: 'christmas' })).status).toBe(401)
    expect((await call(null, 'GET', '/events')).status).toBe(401)
  })
})

describe('inviting', () => {
  it('stops at 50 people a day with a 429, and adds nobody', async () => {
    const alex = await actor('Alex')
    for (let i = 0; i < 49; i++) await RateLimit.hit(`invite:${alex.id}`, 50, 86400, NOW)
    const title = `Big ${uniq()}`
    const res = await call(alex, 'POST', '/events', {
      kind: 'one_time', title, date: '2027-03-14',
      people: [
        { name: 'A', email: addr(), participates: true },
        { name: 'B', email: addr(), participates: true },
      ],
    })
    expect(res.status).toBe(429)
    expect(await sql`select 1 from events where title = ${title}`).toHaveLength(0)

    // One more is still within the limit, since the refused request left no count.
    const one = await call(alex, 'POST', '/events', {
      kind: 'one_time', title, date: '2027-03-14', people: [{ name: 'A', email: addr(), participates: true }],
    })
    expect(one.status).toBe(201)
    const more = await call(alex, 'POST', `/events/${one.json.id}/members`, { name: 'C', email: addr(), participates: true })
    expect(more.status).toBe(429)
    const [{ count }] = await sql`select count(*)::int from event_members where event_id = ${one.json.id}`
    expect(count).toBe(2)
  })

  it('refuses a viewer whose email is not confirmed, but lets them add people who only get gifts', async () => {
    const alex = await actor('Alex')
    await sql`update auth.users set email_confirmed_at = null where lower(email) = lower(${alex.email})`
    const title = `Unconfirmed ${uniq()}`
    const res = await call(alex, 'POST', '/events', {
      kind: 'one_time', title, date: '2027-03-14', people: [{ name: 'A', email: addr(), participates: true }],
    })
    expect(res.status).toBe(403)
    expect(await sql`select 1 from events where title = ${title}`).toHaveLength(0)
    const solo = await call(alex, 'POST', '/events', {
      kind: 'one_time', title, date: '2027-03-14', people: [{ name: 'Zoe', getsGifts: true }],
    })
    expect(solo.status).toBe(201)
  })
})

describe('reading events', () => {
  it('gives the detail with members, and no email addresses', async () => {
    const { alex, ben, eventId, occurrenceId } = await christmas()
    const res = await call(alex, 'GET', `/events/${eventId}`)
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      id: eventId, title: 'Christmas', kind: 'christmas', occurrenceId, date: '2026-12-25',
      pastOccurrences: [], viewerDigestOn: true, viewerIsCreator: true,
    })
    const byName = Object.fromEntries(res.json.members.map((m: any) => [m.person.name, m]))
    expect(byName.Alex).toMatchObject({ getsGifts: false, participates: true, isCreator: true, canCorrectName: false, emailKnown: true })
    expect(byName.Ben).toMatchObject({ getsGifts: true, participates: true, isCreator: false, canCorrectName: false, emailProblem: false })
    expect(byName.Zoe).toMatchObject({ getsGifts: true, participates: false, canCorrectName: true, emailKnown: false })
    expect(res.text).not.toContain('@example.test')
    expect(res.text).not.toContain(ben.email)
    expect(JSON.stringify(res.json.members[0])).not.toMatch(/email"/)
  })

  it('flags a member whose address bounced', async () => {
    const { alex, ben, eventId } = await christmas()
    await sql`update people set email_status = 'bounced' where id = ${ben.id}`
    const res = await call(alex, 'GET', `/events/${eventId}`)
    expect(res.json.members.find((m: any) => m.person.name === 'Ben').emailProblem).toBe(true)
  })

  it('lists upcoming events, and past occurrences one row each, in date order', async () => {
    const alex = await actor('Alex')
    const make = (title: string, date: string) => call(alex, 'POST', '/events', { kind: 'one_time', title, date })
    const later = (await make('Later', '2027-06-01')).json
    const soon = (await make('Soon', '2026-11-20')).json
    const today = (await make('Today', '2026-11-04')).json
    // A recurring event with two past occurrences and a next one.
    const rec = (await call(alex, 'POST', '/events', { kind: 'birthday', title: 'Theo', date: '2026-11-10' })).json
    await sql`insert into occurrences (event_id, date) values (${rec.id}, '2025-11-10'), (${rec.id}, '2024-11-10')`

    const up = await call(alex, 'GET', '/events?scope=upcoming')
    expect(up.json.events.map((e: any) => e.title)).toEqual(['Today', 'Theo', 'Soon', 'Later'])
    expect(up.json.events[0]).toEqual({
      id: today.id, title: 'Today', kind: 'one_time', image: null, date: '2026-11-04', occurrenceId: today.occurrenceId,
    })
    expect(up.json.events.at(-1).occurrenceId).toBe(later.occurrenceId)
    expect(up.json.events[2].id).toBe(soon.id)

    const past = await call(alex, 'GET', '/events?scope=past')
    expect(past.json.events.map((e: any) => `${e.title} ${e.date}`)).toEqual(['Theo 2024-11-10', 'Theo 2025-11-10'])
    expect(past.json.events.every((e: any) => e.id === rec.id)).toBe(true)

    const detail = await call(alex, 'GET', `/events/${rec.id}`)
    expect(detail.json.date).toBe('2026-11-10')
    expect(detail.json.pastOccurrences.map((o: any) => o.date)).toEqual(['2024-11-10', '2025-11-10'])
    expect((await call(alex, 'GET', '/events?scope=nope')).status).toBe(400)
  })

  it('has no idea counts or activity fields in the list', async () => {
    const { alex, eventId } = await christmas()
    const res = await call(alex, 'GET', '/events')
    const row = res.json.events.find((e: any) => e.id === eventId)
    expect(Object.keys(row).sort()).toEqual(['date', 'id', 'image', 'kind', 'occurrenceId', 'title'])
  })

  it('leaves out events the viewer does not participate in', async () => {
    const { ben, zoeId, eventId } = await christmas()
    const stranger = await actor('Stranger')
    expect((await call(stranger, 'GET', '/events')).json.events).toEqual([])
    // A recipient who is not a participant sees nothing, as if not a member.
    await sql`update people set email = ${addr()} where id = ${zoeId}`
    const zoe = { id: zoeId, name: 'Zoe', email: '', token: await tokenFor({ id: zoeId }) }
    expect((await call(zoe, 'GET', '/events')).json.events).toEqual([])
    expect((await call(zoe, 'GET', `/events/${eventId}`)).status).toBe(404)
    expect((await call(ben, 'GET', '/events')).json.events.map((e: any) => e.id)).toEqual([eventId])
  })
})

describe('hidden events', () => {
  it('answers 404 with one identical body on every route for non-members, recipients and removed people', async () => {
    const { alex, ben, eventId, zoeId } = await christmas()
    await sql`update people set email = ${addr()} where id = ${zoeId}`
    const zoe = { id: zoeId, name: 'Zoe', email: '', token: await tokenFor({ id: zoeId }) }
    const stranger = await actor('Stranger')
    const gone = randomUUID()
    await call(alex, 'DELETE', `/events/${eventId}/members/${ben.id}`)

    const routes: [string, string, unknown?][] = [
      ['GET', ''], ['PATCH', '', { title: 'x' }], ['DELETE', ''],
      ['POST', '/members', { name: 'X', getsGifts: true }],
      ['PATCH', `/members/${alex.id}`, { getsGifts: true }], ['DELETE', `/members/${alex.id}`],
    ]
    const bodies = new Set<string>()
    for (const who of [stranger, zoe, ben]) {
      for (const [method, tail, body] of routes) {
        const res = await call(who, method, `/events/${eventId}${tail}`, body)
        expect(res.status, `${who.name} ${method} ${tail}`).toBe(404)
        bodies.add(res.text)
        const missing = await call(who, method, `/events/${gone}${tail}`, body)
        expect(missing.text).toBe(res.text)
      }
    }
    expect(bodies.size).toBe(1)
    expect((await call(alex, 'GET', `/events/not-a-uuid`)).status).toBe(404)
  })

  it('treats a deleted event as nonexistent everywhere', async () => {
    const { alex, ben, eventId } = await christmas()
    expect((await call(alex, 'DELETE', `/events/${eventId}`)).status).toBe(200)
    expect((await sql`select deleted_at from events where id = ${eventId}`)[0].deleted_at).not.toBeNull()
    for (const who of [alex, ben]) {
      expect((await call(who, 'GET', `/events/${eventId}`)).status).toBe(404)
      expect((await call(who, 'GET', '/events')).json.events).toEqual([])
      expect((await call(who, 'GET', '/events?scope=past')).json.events).toEqual([])
      expect((await call(who, 'PATCH', `/events/${eventId}`, { title: 'x' })).status).toBe(404)
    }
    expect((await call(alex, 'GET', '/suggestions')).json.suggestions.map((s: any) => s.kind)).toContain('christmas')
    expect((await call(alex, 'GET', '/contacts')).json.contacts).toEqual([])
  })
})

describe('editing an event', () => {
  it('lets any participant change the title and date, but only the creator stop recurrence', async () => {
    const { alex, ben, eventId } = await christmas()
    expect((await call(ben, 'PATCH', `/events/${eventId}`, { title: 'Family Christmas', date: '2026-12-24' })).status).toBe(200)
    const detail = await call(ben, 'GET', `/events/${eventId}`)
    expect(detail.json).toMatchObject({ title: 'Family Christmas', date: '2026-12-24' })
    expect((await sql`select 1 from activity_log where event_id = ${eventId} and kind = 'event_updated'`)).toHaveLength(1)

    const stop = { recurrence: { type: 'none' } }
    expect((await call(ben, 'PATCH', `/events/${eventId}`, stop)).status).toBe(403)
    expect((await call(ben, 'GET', `/events/${eventId}`)).json.recurrence.type).toBe('fixed')
    expect((await call(alex, 'PATCH', `/events/${eventId}`, stop)).status).toBe(200)
    expect((await call(alex, 'GET', `/events/${eventId}`)).json.recurrence).toEqual({ type: 'none' })
    // Starting it again is an ordinary edit.
    const again = { recurrence: { type: 'fixed', month: 12, day: 24 } }
    expect((await call(ben, 'PATCH', `/events/${eventId}`, again)).status).toBe(200)
  })

  it('rejects bad input and a date that clashes with another occurrence', async () => {
    const { alex, eventId } = await christmas()
    await sql`insert into occurrences (event_id, date) values (${eventId}, '2025-12-25')`
    expect((await call(alex, 'PATCH', `/events/${eventId}`, { title: '  ' })).status).toBe(400)
    expect((await call(alex, 'PATCH', `/events/${eventId}`, { date: 'tomorrow' })).status).toBe(400)
    expect((await call(alex, 'PATCH', `/events/${eventId}`, { recurrence: { type: 'fixed', month: 2, day: 31 } })).status).toBe(400)
    expect((await call(alex, 'PATCH', `/events/${eventId}`, { date: '2025-12-25' })).status).toBe(409)
  })

  it('lets only the creator delete', async () => {
    const { alex, ben, eventId } = await christmas()
    expect((await call(ben, 'DELETE', `/events/${eventId}`)).status).toBe(403)
    expect((await call(alex, 'GET', `/events/${eventId}`)).status).toBe(200)
    expect((await call(alex, 'DELETE', `/events/${eventId}`)).status).toBe(200)
  })
})

describe('adding people', () => {
  it('adds a person with an email, invites them, and does not say whether the address has an account', async () => {
    const { alex, ben, eventId } = await christmas()
    const carla = await actor('Carla')
    const fresh = addr('fresh')
    const withAccount = await call(ben, 'POST', `/events/${eventId}/members`, { name: 'Whoever', email: carla.email, getsGifts: false, participates: true })
    const without = await call(ben, 'POST', `/events/${eventId}/members`, { name: 'Dana', email: fresh, getsGifts: false, participates: true })
    expect(withAccount.status).toBe(201)
    expect(without.status).toBe(201)
    expect(withAccount.json.member.person.name).toBe('Carla')
    expect(without.json.member.person.name).toBe('Dana')
    expect(Object.keys(withAccount.json.member).sort()).toEqual(Object.keys(without.json.member).sort())
    expect(withAccount.text).not.toContain(carla.email)
    expect((await invitations(eventId)).map((r) => r.email).sort()).toEqual([ben.email, carla.email, fresh].sort())
    expect((await call(alex, 'GET', `/events/${eventId}`)).json.members).toHaveLength(5)
  })

  it('adds someone who only gets gifts without an email, and refuses a participant with none', async () => {
    const { ben, eventId } = await christmas()
    const ok = await call(ben, 'POST', `/events/${eventId}/members`, { name: 'Baby', getsGifts: true, participates: false })
    expect(ok.status).toBe(201)
    expect(ok.json.member).toMatchObject({ emailKnown: false, canCorrectName: true })
    const before = await sql`select 1 from people where name = 'Nobody'`
    const bad = await call(ben, 'POST', `/events/${eventId}/members`, { name: 'Nobody', getsGifts: true, participates: true })
    expect(bad.status).toBe(400)
    expect(await sql`select 1 from people where name = 'Nobody'`).toHaveLength(before.length)
    expect((await call(ben, 'POST', `/events/${eventId}/members`, { name: 'Nobody' })).status).toBe(400)
    expect((await call(ben, 'POST', `/events/${eventId}/members`, { name: 'N', email: 'nope', participates: true })).status).toBe(400)
  })

  it('refuses a person who is already on the event, and brings back one who was removed', async () => {
    const { alex, ben, eventId } = await christmas()
    const dupe = await call(alex, 'POST', `/events/${eventId}/members`, { name: 'Ben', email: ben.email, participates: true })
    expect(dupe.status).toBe(409)
    await call(alex, 'DELETE', `/events/${eventId}/members/${ben.id}`)
    const back = await call(alex, 'POST', `/events/${eventId}/members`, { name: 'Ben', email: ben.email, getsGifts: false, participates: true })
    expect(back.status).toBe(201)
    expect(await memberRow(eventId, ben.id)).toMatchObject({ removed_at: null, gets_gifts: false, participates: true })
  })

  it('adds a contact by id only when the viewer shares an event with them', async () => {
    const { alex, ben, eventId } = await christmas()
    const other = await call(alex, 'POST', '/events', { kind: 'valentines' })
    const stranger = await actor('Stranger')
    const viaContact = await call(alex, 'POST', `/events/${other.json.id}/members`, { personId: ben.id })
    expect(viaContact.status).toBe(201)
    expect(viaContact.json.member).toMatchObject({ participates: true, getsGifts: false })
    expect(await invitations(other.json.id)).toHaveLength(1)
    const refused = await call(alex, 'POST', `/events/${other.json.id}/members`, { personId: stranger.id, participates: true })
    expect(refused.status).toBe(404)
    expect(refused.json).toEqual({ error: 'not_found' })
    expect(await memberRow(other.json.id, stranger.id)).toBeUndefined()
    expect((await call(alex, 'POST', `/events/${eventId}/members`, { personId: 'junk' })).status).toBe(404)
  })

  it('does not count a removed person as someone the viewer shares an event with', async () => {
    const { alex, ben, eventId } = await christmas()
    await call(alex, 'DELETE', `/events/${eventId}/members/${ben.id}`)
    const other = await call(alex, 'POST', '/events', { kind: 'valentines' })
    expect((await call(alex, 'POST', `/events/${other.json.id}/members`, { personId: ben.id })).status).toBe(404)
  })
})

describe('contacts and suggestions', () => {
  it('lists only people the viewer shares an event with, by name and id, without email addresses', async () => {
    const { alex, ben, zoeId } = await christmas()
    const res = await call(alex, 'GET', '/contacts')
    expect(res.json.contacts).toEqual([
      { personId: ben.id, name: 'Ben', emailKnown: true },
      { personId: zoeId, name: 'Zoe', emailKnown: false },
    ])
    expect(res.text).not.toContain('@')
    expect((await call(await actor('Stranger'), 'GET', '/contacts')).json.contacts).toEqual([])
    // Ben shares the event with Alex and Zoe, not himself.
    expect((await call(ben, 'GET', '/contacts')).json.contacts.map((c: any) => c.name)).toEqual(['Alex', 'Zoe'])
  })

  it('stops listing someone once they are removed', async () => {
    const { alex, ben, eventId } = await christmas()
    await call(alex, 'DELETE', `/events/${eventId}/members/${ben.id}`)
    expect((await call(alex, 'GET', '/contacts')).json.contacts.map((c: any) => c.name)).toEqual(['Zoe'])
    expect((await call(ben, 'GET', '/contacts')).json.contacts).toEqual([])
  })

  it('suggests occasions the viewer does not already have', async () => {
    const alex = await actor('Alex')
    expect((await call(alex, 'GET', '/suggestions')).json.suggestions).toEqual([
      { kind: 'christmas', title: 'Christmas', date: '2026-12-25' },
    ])
    await call(alex, 'POST', '/events', { kind: 'christmas' })
    expect((await call(alex, 'GET', '/suggestions')).json.suggestions).toEqual([
      { kind: 'valentines', title: "Valentine's Day", date: '2027-02-14' },
    ])
  })
})

describe('changing a person on an event', () => {
  it('lets any participant change gets gifts, either way', async () => {
    const { alex, ben, eventId } = await christmas()
    const off = await call(ben, 'PATCH', `/events/${eventId}/members/${alex.id}`, { getsGifts: true })
    expect(off.status).toBe(200)
    expect(off.json.member).toMatchObject({ getsGifts: true, participates: true })
    expect((await call(ben, 'PATCH', `/events/${eventId}/members/${alex.id}`, { getsGifts: false })).status).toBe(200)
    expect((await call(ben, 'PATCH', `/events/${eventId}/members/${ben.id}`, { getsGifts: false })).json.member.getsGifts).toBe(false)
  })

  it('lets any participant turn participates on, and invites once', async () => {
    const { alex, ben, eventId, zoeId } = await christmas()
    // Zoe has no email, so she can't take part yet.
    expect((await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { participates: true })).status).toBe(400)
    const withEmail = addr('zoe')
    const res = await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { email: withEmail, participates: true })
    expect(res.status).toBe(200)
    expect(res.json.member).toMatchObject({ participates: true, emailKnown: true })
    expect(res.text).not.toContain(withEmail)
    expect((await invitations(eventId)).map((r) => r.email).sort()).toEqual([ben.email, withEmail].sort())

    // Off by the creator and on again: still one invitation for this event.
    await call(alex, 'PATCH', `/events/${eventId}/members/${zoeId}`, { participates: false })
    await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { participates: true })
    expect(await invitations(eventId)).toHaveLength(2)
  })

  it('lets only the creator turn off someone else\'s participates, and anyone turn off their own', async () => {
    const { alex, ben, eventId } = await christmas()
    const carla = await actor('Carla')
    await call(alex, 'POST', `/events/${eventId}/members`, { name: 'Carla', email: carla.email, getsGifts: true, participates: true })

    const byBen = await call(ben, 'PATCH', `/events/${eventId}/members/${carla.id}`, { participates: false })
    expect(byBen.status).toBe(403)
    expect(await memberRow(eventId, carla.id)).toMatchObject({ participates: true })

    const byAlex = await call(alex, 'PATCH', `/events/${eventId}/members/${carla.id}`, { participates: false })
    expect(byAlex.status).toBe(200)
    expect(byAlex.json.member).toMatchObject({ participates: false, getsGifts: true })

    const own = await call(ben, 'PATCH', `/events/${eventId}/members/${ben.id}`, { participates: false })
    expect(own.status).toBe(200)
    expect(await memberRow(eventId, ben.id)).toMatchObject({ participates: false, gets_gifts: true, removed_at: null })
    // Ben still gets gifts but no longer takes part, so he has no access.
    expect((await call(ben, 'GET', `/events/${eventId}`)).status).toBe(404)
  })

  it('keeps at least one toggle on, and treats a person leaving as removal', async () => {
    const { alex, ben, eventId, zoeId } = await christmas()
    await call(ben, 'PATCH', `/events/${eventId}/members/${ben.id}`, { getsGifts: false })

    // Someone else can't leave a person with nothing on.
    const byAlex = await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { participates: false })
    expect(byAlex.status).toBe(400)
    expect((await call(alex, 'PATCH', `/events/${eventId}/members/${zoeId}`, { getsGifts: false })).status).toBe(400)
    expect((await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { participates: false, getsGifts: false })).status).toBe(400)
    expect(await memberRow(eventId, ben.id)).toMatchObject({ participates: true, removed_at: null })

    // Leaving: their own participates off with gets gifts off.
    const leave = await call(ben, 'PATCH', `/events/${eventId}/members/${ben.id}`, { participates: false })
    expect(leave.status).toBe(200)
    expect(leave.json).toEqual({ left: true })
    expect((await memberRow(eventId, ben.id)).removed_at).not.toBeNull()
    expect((await call(ben, 'GET', `/events/${eventId}`)).status).toBe(404)
    expect((await call(ben, 'GET', '/events')).json.events).toEqual([])
    const detail = await call(alex, 'GET', `/events/${eventId}`)
    expect(detail.json.members.map((m: any) => m.person.name)).not.toContain('Ben')
  })

  it('keeps the creator taking part', async () => {
    const { alex, eventId } = await christmas()
    expect((await call(alex, 'PATCH', `/events/${eventId}/members/${alex.id}`, { participates: false })).status).toBe(400)
    expect((await call(alex, 'PATCH', `/events/${eventId}/members/${alex.id}`, { getsGifts: true, participates: false })).status).toBe(400)
    expect((await call(alex, 'DELETE', `/events/${eventId}/members/${alex.id}`)).status).toBe(400)
  })

  it('lets only the creator remove a person; they lose access and their comments stay', async () => {
    const { alex, ben, eventId, occurrenceId, zoeId } = await christmas()
    const [idea] = await sql`
      insert into ideas (occurrence_id, recipient_id, suggested_by, title, email_subject)
      values (${occurrenceId}, ${zoeId}, ${alex.id}, 'Dollhouse', 'Idea') returning id`
    await sql`insert into comments (idea_id, author_id, body) values (${idea.id}, ${ben.id}, 'I will buy it')`

    expect((await call(ben, 'DELETE', `/events/${eventId}/members/${zoeId}`)).status).toBe(403)
    expect((await call(alex, 'DELETE', `/events/${eventId}/members/${ben.id}`)).status).toBe(200)
    expect((await memberRow(eventId, ben.id)).removed_at).not.toBeNull()
    expect((await call(ben, 'GET', `/events/${eventId}`)).status).toBe(404)
    expect(await sql`select 1 from comments where author_id = ${ben.id}`).toHaveLength(1)

    // Removing the recipient takes their ideas out of view: nobody is active for them.
    expect((await call(alex, 'DELETE', `/events/${eventId}/members/${zoeId}`)).status).toBe(200)
    expect((await call(alex, 'DELETE', `/events/${eventId}/members/${zoeId}`)).status).toBe(404)
    expect(await sql`select 1 from ideas where id = ${idea.id}`).toHaveLength(1)
  })

  it('lets only the person themselves change their digest', async () => {
    const { alex, ben, eventId } = await christmas()
    expect((await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { digestOn: false })).status).toBe(403)
    expect((await memberRow(eventId, ben.id)).digest_on).toBe(true)
    const own = await call(ben, 'PATCH', `/events/${eventId}/members/${ben.id}`, { digestOn: false })
    expect(own.status).toBe(200)
    expect((await call(ben, 'GET', `/events/${eventId}`)).json.viewerDigestOn).toBe(false)
    expect((await call(alex, 'GET', `/events/${eventId}`)).json.viewerDigestOn).toBe(true)
    expect((await call(ben, 'PATCH', `/events/${eventId}/members/${ben.id}`, { digestOn: 'no' })).status).toBe(400)
  })

  it('lets any participant correct the name of someone who has never signed in, and nobody rename one who has', async () => {
    const { alex, ben, eventId, zoeId } = await christmas()
    const fix = await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { name: 'Zoey' })
    expect(fix.status).toBe(200)
    expect(fix.json.member.person.name).toBe('Zoey')
    expect((await sql`select name from people where id = ${zoeId}`)[0].name).toBe('Zoey')

    // Ben has signed in: not Alex, and not Ben here either (account settings are for that).
    for (const who of [alex, ben]) {
      const res = await call(who, 'PATCH', `/events/${eventId}/members/${ben.id}`, { name: 'Benjamin' })
      expect(res.status).toBe(403)
    }
    expect((await sql`select name from people where id = ${ben.id}`)[0].name).toBe('Ben')
    expect((await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { name: '' })).status).toBe(400)
  })

  it('merges a gifts-only person into the account that holds the address they are given', async () => {
    const { alex, ben, eventId, zoeId } = await christmas()
    const carla = await actor('Carla')
    const res = await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { email: carla.email.toUpperCase() })
    expect(res.status).toBe(200)
    expect(res.json.member.person).toMatchObject({ id: carla.id, name: 'Carla' })
    expect(res.json.member).toMatchObject({ getsGifts: true, participates: false })
    expect(await sql`select 1 from people where id = ${zoeId}`).toHaveLength(0)
    expect(await memberRow(eventId, carla.id)).toMatchObject({ gets_gifts: true, participates: false })
    const detail = await call(alex, 'GET', `/events/${eventId}`)
    expect(detail.json.members.map((m: any) => m.person.name).sort()).toEqual(['Alex', 'Ben', 'Carla'])
  })

  it('combines the rows when the merged person was already on the event', async () => {
    const { alex, ben, eventId, zoeId } = await christmas()
    const carla = await actor('Carla')
    await call(alex, 'POST', `/events/${eventId}/members`, { name: 'Carla', email: carla.email, getsGifts: false, participates: true })
    const res = await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { email: carla.email })
    expect(res.status).toBe(200)
    expect(res.json.member).toMatchObject({ getsGifts: true, participates: true })
    expect(await sql`select 1 from event_members where event_id = ${eventId} and person_id = ${carla.id}`).toHaveLength(1)
  })

  it('gives an address nobody holds to the gifts-only person', async () => {
    const { ben, eventId, zoeId } = await christmas()
    const email = addr('zoe')
    const res = await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { email })
    expect(res.status).toBe(200)
    expect(res.json.member.person.id).toBe(zoeId)
    expect((await sql`select email from people where id = ${zoeId}`)[0].email).toBe(email)
    expect((await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { email: addr() })).status).toBe(400)
  })

  it('refuses to add an email to a person who has signed in', async () => {
    const { ben, eventId, zoeId } = await christmas()
    await sql`update people set auth_user_id = ${randomUUID()} where id = ${zoeId}`
    const res = await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { email: addr() })
    expect(res.status).toBe(403)
    expect((await sql`select email from people where id = ${zoeId}`)[0].email).toBeNull()
  })
})
