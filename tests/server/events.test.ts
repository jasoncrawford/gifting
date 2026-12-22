import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { setClockForTest } from '../../server/clock.js'
import { sql } from '../../server/db.js'
import { clearTestMail, setMailerForTest } from '../../server/email/mailer.js'
import { withTx } from '../../server/db.js'
import { MAX_ATTEMPTS } from '../../server/models/outbox.js'
import { Person } from '../../server/models/person.js'
import { RateLimit } from '../../server/models/rate-limit.js'
import { service } from '../../server/supabase.js'
import { bearer, tokenFor } from './helpers/auth.js'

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
  // Invitations go out after the response. Wait for them, so the next request sees a sent mail, not
  // one that a later change could still drop (a dropped invitation is sent, and counted, again).
  await backgroundSettled()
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
  // A send from an earlier test must land before the clear, or it would show up in this test's mail.
  await backgroundSettled()
  await clearTestMail()
})
afterEach(() => {
  setClockForTest()
  setMailerForTest(null)
})

describe('creating an event', () => {
  describe('naming the same contact twice', () => {
    // A contact with no address, from an earlier event.
    const contact = async () => {
      const { alex, zoeId } = await christmas()
      return { alex, zoeId }
    }
    const create = (who: Actor, people: unknown[]) =>
      call(who, 'POST', '/events', { kind: 'one_time', title: 'Picnic', date: '2082-06-01', people })

    it('merges once and lists the person once, whichever entry carries the address', async () => {
      for (const order of ['address last', 'address first', 'address twice'] as const) {
        const { alex, zoeId } = await contact()
        const holder = await actor('Holder')
        const plain = { personId: zoeId, getsGifts: true }
        const withAddress = { personId: zoeId, email: holder.email, participates: true }
        const people = order === 'address last' ? [plain, withAddress]
          : order === 'address first' ? [withAddress, plain]
            : [withAddress, { ...withAddress, email: holder.email.toUpperCase() }]
        const res = await create(alex, people)
        expect(res.status, order).toBe(201)
        const rows = await sql`select person_id, gets_gifts, participates from event_members where event_id = ${res.json.id} and person_id <> ${alex.id}`
        expect(rows.map((r) => r.person_id), order).toEqual([holder.id])
        expect(rows[0].participates, order).toBe(true)
        expect(await Person.get(zoeId), order).toBeNull()
      }
    })

    it('refuses two different addresses for one person instead of dropping one', async () => {
      const { alex, zoeId } = await contact()
      const res = await create(alex, [{ personId: zoeId, email: addr('one') }, { personId: zoeId, email: addr('two') }])
      expect(res.status).toBe(400)
      expect(res.json.error).toContain('two different email addresses')
    })
  })

  describe('sending the same draft again', () => {
    const draft = (ben: Actor, clientToken: unknown) => ({
      kind: 'one_time', title: 'Picnic', date: '2082-06-01', clientToken,
      people: [{ name: 'Ben', email: ben.email, participates: true }],
    })
    const picnicsBy = async (who: Actor) =>
      sql`select id from events where creator_id = ${who.id} and title = 'Picnic'`

    it('gives back the first event, with no second invitation or count against the limit', async () => {
      const alex = await actor('Alex')
      const ben = await actor('Ben')
      const clientToken = randomUUID()
      const first = await call(alex, 'POST', '/events', draft(ben, clientToken))
      expect(first.status).toBe(201)
      const [count] = await sql`select count from rate_limits where key = ${`invite:${alex.id}`}`
      const again = await call(alex, 'POST', '/events', draft(ben, clientToken))
      expect(again.status).toBe(200)
      expect(again.json).toEqual(first.json)
      expect(await picnicsBy(alex)).toHaveLength(1)
      expect(await sql`select 1 from email_outbox where kind = 'invitation' and person_id = ${ben.id}`).toHaveLength(1)
      expect((await sql`select count from rate_limits where key = ${`invite:${alex.id}`}`)[0].count).toBe(count.count)
    })

    it('keeps tokens per person, ignores a missing one, refuses a malformed one, and survives two at once', async () => {
      const alex = await actor('Alex')
      const sam = await actor('Sam')
      const ben = await actor('Ben')
      const clientToken = randomUUID()
      const a = await call(alex, 'POST', '/events', draft(ben, clientToken))
      const s = await call(sam, 'POST', '/events', draft(ben, clientToken))
      expect([a.status, s.status]).toEqual([201, 201])
      expect(a.json.id).not.toBe(s.json.id)
      expect((await call(alex, 'POST', '/events', draft(ben, undefined))).status).toBe(201)
      expect((await call(alex, 'POST', '/events', draft(ben, undefined))).status).toBe(201)
      for (const bad of ['nope', 5, '']) expect((await call(alex, 'POST', '/events', draft(ben, bad))).status).toBe(400)

      const carol = await actor('Carol')
      const racing = randomUUID()
      const both = await Promise.all([call(carol, 'POST', '/events', draft(ben, racing)), call(carol, 'POST', '/events', draft(ben, racing))])
      expect(both.map((r) => r.status).sort()).toEqual([200, 201])
      expect(both[0].json).toEqual(both[1].json)
      expect(await picnicsBy(carol)).toHaveLength(1)
    })
  })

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
    expect((await call(alex, 'POST', '/events', { kind: 'one_time', title: 'x', date: '2026-11-03' })).status).toBe(400)
    expect((await call(alex, 'POST', '/events', { kind: 'birthday', title: 'x', date: '2026-11-03', recurrence: { type: 'none' } })).status).toBe(400)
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

describe('a yearly event whose date has passed this year', () => {
  it('starts at the next one', async () => {
    const alex = await actor('Alex')
    const res = await call(alex, 'POST', '/events', { kind: 'birthday', title: 'March', date: '2026-03-14' })
    expect(res.status).toBe(201)
    expect((await sql`select date from occurrences where event_id = ${res.json.id}`)[0].date).toBe('2027-03-14')
    const today = await call(alex, 'POST', '/events', { kind: 'anniversary', title: 'Today', date: '2026-11-04' })
    expect((await sql`select date from occurrences where event_id = ${today.json.id}`)[0].date).toBe('2026-11-04')
    const feb = await call(alex, 'POST', '/events', { kind: 'birthday', title: 'Leap', date: '2024-02-29' })
    expect((await sql`select date from occurrences where event_id = ${feb.json.id}`)[0].date).toBe('2027-02-28')
  })

  it('rejects a repeat rule that does not fall on the date, and ignores one for a one-time event', async () => {
    const alex = await actor('Alex')
    const mismatch = await call(alex, 'POST', '/events', {
      kind: 'birthday', title: 'x', date: '2027-03-14', recurrence: { type: 'fixed', month: 4, day: 14 },
    })
    expect(mismatch.status).toBe(400)
    const match = await call(alex, 'POST', '/events', {
      kind: 'other_annual', title: 'Mum', date: '2027-05-09', recurrence: { type: 'nth_weekday', month: 5, weekday: 0, n: 2 },
    })
    expect(match.status).toBe(201)
    const one = await call(alex, 'POST', '/events', {
      kind: 'one_time', title: 'Party', date: '2027-03-14', recurrence: { type: 'fixed', month: 4, day: 14 },
    })
    expect(one.status).toBe(201)
    expect((await sql`select recurrence from events where id = ${one.json.id}`)[0].recurrence).toEqual({ type: 'none' })
  })

  it('counts today as the date in New York, not UTC', async () => {
    const alex = await actor('Alex')
    // 02:00 UTC on the 5th is 21:00 on the 4th in New York.
    setClockForTest(() => new Date('2026-11-05T02:00:00Z'))
    const res = await call(alex, 'POST', '/events', { kind: 'one_time', title: 'Tonight', date: '2026-11-04' })
    expect(res.status).toBe(201)
    expect((await call(alex, 'GET', '/events')).json.events.map((e: any) => e.title)).toEqual(['Tonight'])
    expect((await call(alex, 'GET', '/events?scope=past')).json.events).toEqual([])
    expect((await call(alex, 'POST', '/events', { kind: 'one_time', title: 'Yesterday', date: '2026-11-03' })).status).toBe(400)
    // Just after midnight in New York it is the 5th.
    setClockForTest(() => new Date('2026-11-05T05:30:00Z'))
    expect((await call(alex, 'GET', '/events')).json.events).toEqual([])
    expect((await call(alex, 'GET', '/events?scope=past')).json.events.map((e: any) => e.title)).toEqual(['Tonight'])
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

  it('refuses a viewer whose email is not confirmed any request that submits an address, but not name-only people', async () => {
    const alex = await actor('Alex')
    await sql`update auth.users set email_confirmed_at = null where lower(email) = lower(${alex.email})`
    const title = `Unconfirmed ${uniq()}`
    const body = (people: unknown[]) => ({ kind: 'one_time', title, date: '2027-03-14', people })
    for (const person of [
      { name: 'A', email: addr(), participates: true },
      { name: 'A', email: addr(), getsGifts: true },
    ]) {
      expect((await call(alex, 'POST', '/events', body([person]))).status).toBe(403)
    }
    expect(await sql`select 1 from events where title = ${title}`).toHaveLength(0)
    const solo = await call(alex, 'POST', '/events', body([{ name: 'Zoe', getsGifts: true }]))
    expect(solo.status).toBe(201)
    const id = solo.json.id
    expect((await call(alex, 'POST', `/events/${id}/members`, { name: 'B', email: addr(), getsGifts: true })).status).toBe(403)
    expect((await call(alex, 'POST', `/events/${id}/members`, { name: 'C', getsGifts: true })).status).toBe(201)
    const [zoe] = await sql`select person_id from event_members m join people p on p.id = m.person_id where m.event_id = ${id} and p.name = 'Zoe'`
    expect((await call(alex, 'PATCH', `/events/${id}/members/${zoe.person_id}`, { email: addr() })).status).toBe(403)
  })

  it('spends the daily limit on every address submitted, once per person, and never on name-only people', async () => {
    const alex = await actor('Alex')
    const count = async () => (await sql`select count from rate_limits where key = ${`invite:${alex.id}`}`)[0]?.count ?? 0
    const ben = await actor('Ben')
    // Ben is both submitted by address and invited: one count.
    const made = await call(alex, 'POST', '/events', {
      kind: 'christmas',
      people: [{ name: 'Ben', email: ben.email, participates: true }, { name: 'Zoe', getsGifts: true }],
    })
    expect(await count()).toBe(1)
    const id = made.json.id
    const zoe = (await sql`select person_id from event_members m join people p on p.id = m.person_id where m.event_id = ${id} and p.name = 'Zoe'`)[0].person_id
    // An address for a gifts-only person counts, and so does inviting them in the same request, once.
    await call(alex, 'PATCH', `/events/${id}/members/${zoe}`, { email: addr(), participates: true })
    expect(await count()).toBe(2)
    // Off and on again: the invitation was already queued and no address is submitted.
    await call(alex, 'PATCH', `/events/${id}/members/${zoe}`, { participates: false })
    await call(alex, 'PATCH', `/events/${id}/members/${zoe}`, { participates: true })
    expect(await count()).toBe(2)
    // Gifts-only with an address counts too.
    await call(alex, 'POST', `/events/${id}/members`, { name: 'G', email: addr(), getsGifts: true })
    expect(await count()).toBe(3)
    await call(alex, 'POST', `/events/${id}/members`, { name: 'H', getsGifts: true })
    expect(await count()).toBe(3)

    // At the limit, an address is refused whether or not the person would be invited.
    for (let i = 0; i < 47; i++) await RateLimit.hit(`invite:${alex.id}`, 50, 86400, NOW)
    expect((await call(alex, 'POST', `/events/${id}/members`, { name: 'I', email: addr(), getsGifts: true })).status).toBe(429)
    expect((await call(alex, 'PATCH', `/events/${id}/members/${zoe}`, { digestOn: false })).status).toBe(403)
    expect((await call(alex, 'POST', `/events/${id}/members`, { name: 'J', getsGifts: true })).status).toBe(201)
    const bare = (await call(alex, 'POST', `/events/${id}/members`, { name: 'K', getsGifts: true })).json.member.person.id
    expect((await call(alex, 'PATCH', `/events/${id}/members/${bare}`, { email: addr() })).status).toBe(429)
    expect((await sql`select email from people where id = ${bare}`)[0].email).toBeNull()
  })

  it('does not let one request carry 100 addresses past the limit', async () => {
    const alex = await actor('Alex')
    const people = Array.from({ length: 60 }, (_, i) => ({ name: `P${i}`, email: addr(), getsGifts: true }))
    const title = `Many ${uniq()}`
    expect((await call(alex, 'POST', '/events', { kind: 'one_time', title, date: '2027-03-14', people })).status).toBe(429)
    expect(await sql`select 1 from events where title = ${title}`).toHaveLength(0)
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

  it('lists upcoming events, and past occurrences one row each (newest first), upcoming in date order', async () => {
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
      id: today.id, title: 'Today', kind: 'one_time', image: null, date: '2026-11-04', occurrenceId: today.occurrenceId, digestOn: true,
    })
    expect(up.json.events.at(-1).occurrenceId).toBe(later.occurrenceId)
    expect(up.json.events[2].id).toBe(soon.id)

    const past = await call(alex, 'GET', '/events?scope=past')
    expect(past.json.events.map((e: any) => `${e.title} ${e.date}`)).toEqual(['Theo 2025-11-10', 'Theo 2024-11-10'])
    expect(past.json.events.every((e: any) => e.id === rec.id)).toBe(true)

    const detail = await call(alex, 'GET', `/events/${rec.id}`)
    expect(detail.json.date).toBe('2026-11-10')
    expect(detail.json.pastOccurrences.map((o: any) => o.date)).toEqual(['2024-11-10', '2025-11-10'])
    expect(detail.json.pastOccurrences.every((o: any) => o.isPast === true)).toBe(true)
    expect(detail.json.isPast).toBe(false)
    expect((await call(alex, 'GET', '/events?scope=nope')).status).toBe(400)
  })

  it('says when the only occurrence has passed, so the current one is not offered for editing', async () => {
    const { alex, eventId, occurrenceId } = await christmas()
    expect((await call(alex, 'GET', `/events/${eventId}`)).json.isPast).toBe(false)
    // The last occurrence stays "current" once all have passed, and is marked as past.
    await sql`update occurrences set date = '2026-11-03' where id = ${occurrenceId}`
    const detail = await call(alex, 'GET', `/events/${eventId}`)
    expect(detail.json).toMatchObject({ occurrenceId, date: '2026-11-03', isPast: true, pastOccurrences: [] })
    // Today is not past.
    await sql`update occurrences set date = '2026-11-04' where id = ${occurrenceId}`
    expect((await call(alex, 'GET', `/events/${eventId}`)).json.isPast).toBe(false)
  })

  it('has no idea counts or activity fields in the list', async () => {
    const { alex, eventId } = await christmas()
    const res = await call(alex, 'GET', '/events')
    const row = res.json.events.find((e: any) => e.id === eventId)
    expect(Object.keys(row).sort()).toEqual(['date', 'digestOn', 'id', 'image', 'kind', 'occurrenceId', 'title'])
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
      // A malformed body is answered after the membership check, so it can't tell a non-member apart.
      ['PATCH', '', { title: '' }], ['PATCH', '', { date: 'nope' }], ['POST', '/members', { name: '' }],
      ['POST', '/members', { personId: 'junk' }], ['PATCH', `/members/${alex.id}`, { email: 'nope' }],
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
    const unknownRoute = await call(stranger, 'GET', '/no/such/route')
    expect(unknownRoute.status).toBe(404)
    expect([...bodies][0]).toBe(unknownRoute.text)
    for (const raw of ['not json', '[]']) {
      const res = await app.request(`/api/events/${eventId}/members`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer(stranger.token) }, body: raw,
      })
      expect(res.status).toBe(404)
      expect(await res.text()).toBe(unknownRoute.text)
    }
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
    await sql`insert into occurrences (event_id, date) values (${eventId}, '2027-12-25')`
    expect((await call(alex, 'PATCH', `/events/${eventId}`, { title: '  ' })).status).toBe(400)
    expect((await call(alex, 'PATCH', `/events/${eventId}`, { date: 'tomorrow' })).status).toBe(400)
    expect((await call(alex, 'PATCH', `/events/${eventId}`, { recurrence: { type: 'fixed', month: 2, day: 31 } })).status).toBe(400)
    expect((await call(alex, 'PATCH', `/events/${eventId}`, { date: '2027-12-25' })).status).toBe(409)
  })

  it('does not let a date edit rewrite the past', async () => {
    const { alex, eventId } = await christmas()
    expect((await call(alex, 'PATCH', `/events/${eventId}`, { date: '2026-11-03' })).status).toBe(400)
    expect((await call(alex, 'PATCH', `/events/${eventId}`, { date: '2026-11-04' })).status).toBe(200)
    // Once the event has passed (rollover not run yet) its date is fixed.
    setClockForTest(() => new Date('2026-12-01T12:00:00Z'))
    await sql`update occurrences set date = '2026-11-20' where event_id = ${eventId}`
    expect((await call(alex, 'PATCH', `/events/${eventId}`, { date: '2026-12-25' })).status).toBe(400)
    expect((await sql`select date from occurrences where event_id = ${eventId}`)[0].date).toBe('2026-11-20')
    expect((await call(alex, 'PATCH', `/events/${eventId}`, { title: 'Still editable' })).status).toBe(200)
  })

  it('does not log or signal an edit that changes nothing', async () => {
    const { alex, eventId } = await christmas()
    const logs = async () => (await sql`select 1 from activity_log where event_id = ${eventId}`).length
    const before = await logs()
    expect((await call(alex, 'PATCH', `/events/${eventId}`, {})).status).toBe(200)
    expect(await logs()).toBe(before)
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

  describe('correcting a bounced address to one that already has an account', () => {
    const bounced = async (alex: Actor, eventId: string) => {
      const added = await call(alex, 'POST', `/events/${eventId}/members`, { name: 'Dana', email: addr('dana'), getsGifts: false, participates: true })
      expect(added.status).toBe(201)
      await backgroundSettled()
      const dana = added.json.member.person.id as string
      await sql`update people set email_status = 'bounced' where id = ${dana}`
      return dana
    }
    const capture = () => {
      const sent: string[] = []
      setMailerForTest(async (m) => {
        sent.push(m.to)
        return { id: randomUUID() }
      })
      return sent
    }

    it('invites them to this event, once, when they are newly taking part', async () => {
      const { alex, eventId } = await christmas()
      const dana = await bounced(alex, eventId)
      const holder = await actor('Holder')
      const sent = capture()
      const res = await call(alex, 'PATCH', `/events/${eventId}/members/${dana}`, { email: holder.email })
      expect(res.status).toBe(200)
      await backgroundSettled()
      expect(res.json.member.person.id).toBe(holder.id)
      expect(sent).toEqual([holder.email])
      expect((await invitations(eventId)).filter((r) => r.dedupe_key === `invitation:${eventId}:${holder.id}`)).toHaveLength(1)
    })

    it('sends nothing to someone already taking part in the event', async () => {
      const { alex, ben, eventId } = await christmas()
      const dana = await bounced(alex, eventId)
      await backgroundSettled()
      const sent = capture()
      const res = await call(alex, 'PATCH', `/events/${eventId}/members/${dana}`, { email: ben.email })
      expect(res.status).toBe(200)
      await backgroundSettled()
      expect(res.json.member.person.id).toBe(ben.id)
      expect(sent).toEqual([])
    })

    it('sends nothing when the merged person only gets gifts here', async () => {
      const { alex, eventId } = await christmas()
      const dana = await bounced(alex, eventId)
      await sql`update event_members set participates = false, gets_gifts = true where event_id = ${eventId} and person_id = ${dana}`
      const holder = await actor('Holder')
      const sent = capture()
      const res = await call(alex, 'PATCH', `/events/${eventId}/members/${dana}`, { email: holder.email })
      expect(res.status).toBe(200)
      await backgroundSettled()
      expect(sent).toEqual([])
    })
  })

  describe('an invitation that ran out of attempts', () => {
    const lost = async (alex: Actor, eventId: string) => {
      const dana = (await call(alex, 'POST', `/events/${eventId}/members`, { name: 'Dana', email: addr('dana'), participates: true })).json.member.person.id as string
      await backgroundSettled()
      await sql`update email_outbox set sent_at = null, attempts = ${MAX_ATTEMPTS} where dedupe_key = ${`invitation:${eventId}:${dana}`}`
      return dana
    }

    it('is replaced when the person is invited again, and sends', async () => {
      const { alex, eventId } = await christmas()
      const dana = await lost(alex, eventId)
      const sent: string[] = []
      setMailerForTest(async (m) => {
        sent.push(m.to)
        return { id: randomUUID() }
      })
      expect((await call(alex, 'DELETE', `/events/${eventId}/members/${dana}`)).status).toBe(200)
      expect((await call(alex, 'POST', `/events/${eventId}/members`, { personId: dana, getsGifts: false, participates: true })).status).toBe(201)
      await backgroundSettled()
      expect(sent).toHaveLength(1)
      const rows = (await invitations(eventId)).filter((r) => r.person_id === dana)
      expect(rows).toHaveLength(1)
      expect(rows[0].attempts).toBe(1)
      expect(rows[0].sent_at).not.toBeNull()
    })

    it('still dedupes one that is on its way or has gone', async () => {
      const { alex, eventId } = await christmas()
      const dana = await lost(alex, eventId)
      // Still has attempts left: it can yet send, so no second row and no second mail.
      await sql`update email_outbox set attempts = 1 where dedupe_key = ${`invitation:${eventId}:${dana}`}`
      const sent: string[] = []
      setMailerForTest(async (m) => {
        sent.push(m.to)
        return { id: randomUUID() }
      })
      await call(alex, 'DELETE', `/events/${eventId}/members/${dana}`)
      await call(alex, 'POST', `/events/${eventId}/members`, { personId: dana, getsGifts: false, participates: true })
      await backgroundSettled()
      expect(sent).toEqual([])
      expect((await invitations(eventId)).filter((r) => r.person_id === dana)).toHaveLength(1)
    })
  })

  it('sends a fresh invitation to a corrected address, once per address, and not for other events', async () => {
    const { alex, eventId } = await christmas()
    const other = await call(alex, 'POST', '/events', { kind: 'one_time', title: 'Other', date: '2026-12-01' })
    const first = addr('dana')
    const added = { name: 'Dana', email: first, getsGifts: false, participates: true }
    const dana = (await call(alex, 'POST', `/events/${eventId}/members`, added)).json.member.person.id as string
    expect((await call(alex, 'POST', `/events/${other.json.id}/members`, { ...added, email: first })).status).toBe(201)
    await backgroundSettled()
    const sent: string[] = []
    setMailerForTest(async (m) => {
      sent.push(m.to)
      return { id: randomUUID() }
    })
    const otherBefore = await invitations(other.json.id)
    const bounce = () => sql`update people set email_status = 'bounced' where id = ${dana}`
    const fixTo = async (email: string) => {
      await bounce()
      const res = await call(alex, 'PATCH', `/events/${eventId}/members/${dana}`, { email })
      expect(res.status).toBe(200)
      await backgroundSettled()
    }

    const fixed = addr('Dana-Fixed')
    await fixTo(fixed)
    expect(sent).toEqual([fixed])
    const rows = await invitations(eventId)
    expect(rows.filter((r) => r.person_id === dana).map((r) => r.dedupe_key).sort()).toEqual(
      [`invitation:${eventId}:${dana}`, `invitation:${eventId}:${dana}:${fixed.toLowerCase()}`].sort(),
    )
    // The same address again (any case), after another bounce: no second mail.
    await fixTo(fixed.toUpperCase())
    expect(sent).toEqual([fixed])
    expect(await invitations(eventId)).toHaveLength(rows.length)
    // Another event's invitation isn't sent again.
    expect(await invitations(other.json.id)).toHaveLength(otherBefore.length)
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
  it('lets anyone set what someone who has not signed in goes by, and only them once they have', async () => {
    const { alex, ben, eventId, zoeId } = await christmas()
    const shortNameOf = async (id: string) => (await sql`select short_name from people where id = ${id}`)[0].short_name
    const set = await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { name: 'Zoe Adams', shortName: ' Zo ' })
    expect(set.status).toBe(200)
    expect(await shortNameOf(zoeId)).toBe('Zo')
    const detail = await call(alex, 'GET', `/events/${eventId}`)
    expect(detail.json.members.find((m: { person: { id: string } }) => m.person.id === zoeId).person).toMatchObject({ name: 'Zoe Adams', shortName: 'Zo' })
    // Blank, or the first word of the name, is the same as saying nothing.
    expect((await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { shortName: 'Zoe' })).status).toBe(200)
    expect(await shortNameOf(zoeId)).toBeNull()
    expect((await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { shortName: 'x'.repeat(51) })).status).toBe(400)
    expect((await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { shortName: 7 })).status).toBe(400)
    // Ben has signed in: what he goes by is his to say.
    expect((await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { shortName: 'Benny' })).status).toBe(403)
    expect(await shortNameOf(ben.id)).toBeNull()
  })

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

  it('hands the event to the earliest-added participant when the creator leaves', async () => {
    const { alex, ben, eventId } = await christmas()
    const carla = await actor('Carla')
    await call(alex, 'POST', `/events/${eventId}/members`, { name: 'Carla', email: carla.email, participates: true })
    const creator = async () => (await sql`select creator_id from events where id = ${eventId}`)[0].creator_id

    const left = await call(alex, 'PATCH', `/events/${eventId}/members/${alex.id}`, { participates: false })
    expect(left.status).toBe(200)
    expect(left.json).toEqual({ left: true })
    expect(await creator()).toBe(ben.id)
    expect((await memberRow(eventId, alex.id)).removed_at).not.toBeNull()
    expect((await call(alex, 'GET', `/events/${eventId}`)).status).toBe(404)
    expect((await call(ben, 'GET', `/events/${eventId}`)).json.viewerIsCreator).toBe(true)
    expect((await call(ben, 'DELETE', `/events/${eventId}/members/${carla.id}`)).status).toBe(200)
  })

  it('hands over when the creator stops taking part but still gets gifts, and keeps them as a recipient', async () => {
    const { alex, ben, eventId } = await christmas()
    const res = await call(alex, 'PATCH', `/events/${eventId}/members/${alex.id}`, { getsGifts: true, participates: false })
    expect(res.status).toBe(200)
    expect(await memberRow(eventId, alex.id)).toMatchObject({ gets_gifts: true, participates: false, removed_at: null })
    expect((await sql`select creator_id from events where id = ${eventId}`)[0].creator_id).toBe(ben.id)
  })

  it('tells a creator with nobody to hand over to to delete the event instead', async () => {
    const alex = await actor('Alex')
    const made = await call(alex, 'POST', '/events', { kind: 'christmas', people: [{ name: 'Zoe', getsGifts: true }] })
    const res = await call(alex, 'PATCH', `/events/${made.json.id}/members/${alex.id}`, { participates: false })
    expect(res.status).toBe(400)
    expect(res.json.error).toMatch(/delete/i)
    expect(await memberRow(made.json.id, alex.id)).toMatchObject({ participates: true, removed_at: null })
    expect((await call(alex, 'DELETE', `/events/${made.json.id}/members/${alex.id}`)).status).toBe(400)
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

    // The recipient's ideas stay in the table; who can see them is the idea routes' business.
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

  it('does not log a digest-only or empty change', async () => {
    const { ben, eventId } = await christmas()
    const logs = async () => (await sql`select 1 from activity_log where event_id = ${eventId}`).length
    const before = await logs()
    expect((await call(ben, 'PATCH', `/events/${eventId}/members/${ben.id}`, { digestOn: false })).status).toBe(200)
    const none = await call(ben, 'PATCH', `/events/${eventId}/members/${ben.id}`, {})
    expect(none.status).toBe(200)
    expect(none.json.member.person.name).toBe('Ben')
    expect(await logs()).toBe(before)
  })

  it('leaves a deleted account out of removedMembers and refuses it by id', async () => {
    const { alex, ben, eventId } = await christmas()
    const carla = await actor('Carla')
    await call(alex, 'POST', `/events/${eventId}/members`, { name: 'Carla', email: carla.email, participates: true })
    await call(alex, 'DELETE', `/events/${eventId}/members/${carla.id}`)
    expect((await call(ben, 'GET', `/events/${eventId}`)).json.removedMembers.map((r: any) => r.person.id)).toEqual([carla.id])

    await withTx(async (tx) => {
      await (await Person.get(carla.id, tx))!.anonymize(NOW, tx)
    })
    expect((await sql`select deleted_at from people where id = ${carla.id}`)[0].deleted_at).not.toBeNull()
    expect((await Person.get(carla.id))!.isDeleted).toBe(true)
    expect((await call(ben, 'GET', `/events/${eventId}`)).json.removedMembers).toEqual([])
    const add = await call(ben, 'POST', `/events/${eventId}/members`, { personId: carla.id, getsGifts: true })
    expect(add.status).toBe(404)
    expect(add.json).toEqual({ error: 'not_found' })
    expect((await memberRow(eventId, carla.id)).removed_at).not.toBeNull()
  })

  it('lists removed people and lets a participant bring one back by id', async () => {
    const { alex, ben, eventId, zoeId } = await christmas()
    await call(alex, 'DELETE', `/events/${eventId}/members/${zoeId}`)
    const detail = await call(ben, 'GET', `/events/${eventId}`)
    // What she had when she left comes with her, so Add back can restore it.
    expect(detail.json.removedMembers).toEqual([{ person: { id: zoeId, name: 'Zoe', shortName: 'Zoe', photoUrl: null }, getsGifts: true, participates: false }])
    expect(detail.json.members.map((m: any) => m.person.id)).not.toContain(zoeId)
    // Zoe has no email and is no longer a contact, but the event's own list can offer her back.
    const back = await call(ben, 'POST', `/events/${eventId}/members`, { personId: zoeId, getsGifts: true, participates: false })
    expect(back.status).toBe(201)
    expect(await memberRow(eventId, zoeId)).toMatchObject({ removed_at: null, gets_gifts: true })
    expect((await call(ben, 'GET', `/events/${eventId}`)).json.removedMembers).toEqual([])
    // Someone removed from another event can't be named here.
    const other = await call(alex, 'POST', '/events', { kind: 'valentines', people: [{ name: 'Y', getsGifts: true }] })
    const yId = (await sql`select person_id from event_members m join people p on p.id = m.person_id where m.event_id = ${other.json.id} and p.name = 'Y'`)[0].person_id
    await call(alex, 'DELETE', `/events/${other.json.id}/members/${yId}`)
    expect((await call(ben, 'POST', `/events/${eventId}/members`, { personId: yId, getsGifts: true })).status).toBe(404)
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

  describe('photos of other people', () => {
    const png = () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
    // A photo uploaded for `personId` through the member route, as `who`.
    async function uploadFor(who: Actor, eventId: string, personId: string) {
      const up = await call(who, 'POST', `/events/${eventId}/members/${personId}/photo`, { contentType: 'image/png' })
      expect(up.status).toBe(200)
      expect((await service.storage.from('avatars').uploadToSignedUrl(up.json.path, up.json.token, png())).error).toBeNull()
      return up.json.path as string
    }
    const photoOf = async (id: string) => (await sql`select photo_path from people where id = ${id}`)[0].photo_path

    it('lets any participant set, change and remove the photo, kept under the person\'s own id', async () => {
      const { ben, eventId, zoeId } = await christmas()
      const path = await uploadFor(ben, eventId, zoeId)
      expect(path).toMatch(new RegExp(`^${zoeId}/[0-9a-f-]{36}\\.png$`))
      const set = await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { photoPath: path })
      expect(set.status).toBe(200)
      expect(set.json.member.person.photoUrl).toContain(`/avatars/${path}`)
      expect(await photoOf(zoeId)).toBe(path)
      const log = await sql`select kind, actor_id, details from activity_log where event_id = ${eventId} and kind = 'member_changed'`
      expect(log[0]).toMatchObject({ kind: 'member_changed', actor_id: ben.id, details: { personId: zoeId } })

      const next = await uploadFor(ben, eventId, zoeId)
      expect((await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { photoPath: next })).status).toBe(200)
      expect(await photoOf(zoeId)).toBe(next)
      const cleared = await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { photoPath: null })
      expect(cleared.status).toBe(200)
      expect(cleared.json.member.person.photoUrl).toBeNull()
    })

    it('accepts only an uploaded path made for that person', async () => {
      const { alex, ben, eventId, zoeId } = await christmas()
      // Not uploaded yet.
      const up = await call(ben, 'POST', `/events/${eventId}/members/${zoeId}/photo`, { contentType: 'image/png' })
      expect((await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { photoPath: up.json.path })).status).toBe(400)
      // Another not-signed-in member's photo can't be given to Zoe, nor the viewer's own.
      await call(alex, 'POST', `/events/${eventId}/members`, { name: 'Max', getsGifts: true })
      const [max] = await sql`select p.id from event_members m join people p on p.id = m.person_id where m.event_id = ${eventId} and p.name = 'Max'`
      const maxPath = await uploadFor(ben, eventId, max.id)
      expect((await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { photoPath: maxPath })).status).toBe(400)
      const own = await call(ben, 'POST', '/account/photo', { contentType: 'image/png' })
      await service.storage.from('avatars').uploadToSignedUrl(own.json.path, own.json.token, png())
      expect((await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { photoPath: own.json.path })).status).toBe(400)
      expect((await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { photoPath: 'https://evil.test/a.png' })).status).toBe(400)
      expect((await call(ben, 'POST', `/events/${eventId}/members/${zoeId}/photo`, { contentType: 'application/pdf' })).status).toBe(400)
      expect(await photoOf(zoeId)).toBeNull()
    })

    it('refuses someone who only gets gifts, and someone not on the event', async () => {
      const { alex, ben, eventId, zoeId } = await christmas()
      const path = await uploadFor(ben, eventId, zoeId)
      const carla = await actor('Carla')
      await call(alex, 'POST', `/events/${eventId}/members`, { name: 'Carla', email: carla.email, getsGifts: true, participates: false })
      const outsider = await actor('Olive')
      for (const who of [carla, outsider]) {
        expect((await call(who, 'POST', `/events/${eventId}/members/${zoeId}/photo`, { contentType: 'image/png' })).status).toBe(404)
        expect((await call(who, 'PATCH', `/events/${eventId}/members/${zoeId}`, { photoPath: path })).status).toBe(404)
      }
      expect(await photoOf(zoeId)).toBeNull()
      // Not for someone who isn't on this event, even a contact elsewhere.
      const other = await call(alex, 'POST', '/events', { kind: 'valentines', people: [{ name: 'Y', getsGifts: true }] })
      const [y] = await sql`select p.id from event_members m join people p on p.id = m.person_id where m.event_id = ${other.json.id} and p.name = 'Y'`
      expect((await call(ben, 'POST', `/events/${eventId}/members/${y.id}/photo`, { contentType: 'image/png' })).status).toBe(404)
    })

    it('emails a signed-in person once when someone else adds their photo', async () => {
      const { alex, ben, eventId } = await christmas()
      const carla = await actor('Carla')
      await call(alex, 'POST', `/events/${eventId}/members`, { name: 'Carla', email: carla.email, participates: true })
      const mails = () => sql`select payload from email_outbox where person_id = ${ben.id} and kind = 'photo_added'`
      await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { photoPath: await uploadFor(alex, eventId, ben.id) })
      expect(await mails()).toEqual([{ payload: { uploaderId: alex.id } }])
      await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { photoPath: null })
      // A different uploader the second time still does not send a second email.
      await call(carla, 'PATCH', `/events/${eventId}/members/${ben.id}`, { photoPath: await uploadFor(carla, eventId, ben.id) })
      expect(await mails()).toEqual([{ payload: { uploaderId: alex.id } }])
    })

    it('sends no photo email to someone who has never signed in', async () => {
      const { ben, eventId, zoeId } = await christmas()
      await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { photoPath: await uploadFor(ben, eventId, zoeId) })
      expect(await sql`select 1 from email_outbox where person_id = ${zoeId} and kind = 'photo_added'`).toHaveLength(0)
    })

    it('lets others add a photo for a signed-in person who has none', async () => {
      const { alex, ben, eventId } = await christmas()
      expect((await call(alex, 'GET', `/events/${eventId}`)).json.members.find((m: any) => m.person.id === ben.id).canSetPhoto).toBe(true)
      const path = await uploadFor(alex, eventId, ben.id)
      expect((await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { photoPath: path })).status).toBe(200)
      expect(await photoOf(ben.id)).toBe(path)
    })

    it('locks the photo once the person sets or removes their own', async () => {
      const { alex, ben, eventId } = await christmas()
      expect((await call(ben, 'PATCH', '/account', { photoPath: null })).status).toBe(200)
      const res = await call(alex, 'POST', `/events/${eventId}/members/${ben.id}/photo`, { contentType: 'image/png' })
      expect(res.status).toBe(403)
      expect(res.json.error).toBe("They've chosen their own photo.")
      expect((await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { photoPath: null })).status).toBe(403)
      expect((await call(alex, 'GET', `/events/${eventId}`)).json.members.find((m: any) => m.person.id === ben.id).canSetPhoto).toBe(false)
    })

    it('does not lock on Skip', async () => {
      const { alex, ben, eventId } = await christmas()
      await call(ben, 'PATCH', '/account', { photoPromptedAt: true })
      expect((await call(alex, 'POST', `/events/${eventId}/members/${ben.id}/photo`, { contentType: 'image/png' })).status).toBe(200)
    })

    it('refuses your own photo through the member route', async () => {
      const { ben, eventId } = await christmas()
      const res = await call(ben, 'POST', `/events/${eventId}/members/${ben.id}/photo`, { contentType: 'image/png' })
      expect(res.status).toBe(403)
      expect(res.json.error).toBe('Change your own photo in your account settings.')
      expect((await call(ben, 'PATCH', `/events/${eventId}/members/${ben.id}`, { photoPath: null })).status).toBe(403)
    })

    it('shows a birthday recipient\'s new photo as the event image', async () => {
      const alex = await actor('Alex')
      const ben = await actor('Ben')
      const res = await call(alex, 'POST', '/events', {
        kind: 'birthday', title: "Theo's birthday", date: '2027-03-01',
        people: [{ name: 'Theo', getsGifts: true }, { name: 'Ben', email: ben.email, participates: true }],
      })
      expect(res.status).toBe(201)
      const eventId = res.json.id as string
      const [theo] = await sql`select p.id from event_members m join people p on p.id = m.person_id where m.event_id = ${eventId} and p.name = 'Theo'`
      const path = await uploadFor(ben, eventId, theo.id)
      await call(ben, 'PATCH', `/events/${eventId}/members/${theo.id}`, { photoPath: path })
      const detail = await call(alex, 'GET', `/events/${eventId}`)
      expect(detail.json.image).toContain(`/avatars/${path}`)
      const list = await call(alex, 'GET', '/events')
      expect(list.json.events.find((e: any) => e.id === eventId).image).toContain(`/avatars/${path}`)
    })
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

describe('a birthday event image', () => {
  const photo = 'https://example.test/theo.png'

  async function birthday(recipients: string[]) {
    const alex = await actor('Alex')
    const theo = await actor('Theo')
    const other = await actor('Other')
    await sql`update people set photo_path = ${photo} where id = ${theo.id}`
    const people = [
      { personId: theo.id, getsGifts: recipients.includes('theo'), participates: true },
      { name: 'Other', email: other.email, getsGifts: recipients.includes('other'), participates: true },
    ]
    // Theo must be a contact to be added by id.
    await call(alex, 'POST', '/events', { kind: 'christmas', people: [{ name: 'Theo', email: theo.email, getsGifts: false, participates: true }] })
    const [theoRow] = await sql`select id from people where lower(email) = lower(${theo.email})`
    people[0].personId = theoRow.id
    const res = await call(alex, 'POST', '/events', { kind: 'birthday', title: "Theo's birthday", date: '2027-03-14', people })
    expect(res.status).toBe(201)
    return { alex, theo, eventId: res.json.id as string }
  }

  it("is the recipient's photo when exactly one person gets gifts, in the detail and the list", async () => {
    const { alex, eventId } = await birthday(['theo'])
    expect((await call(alex, 'GET', `/events/${eventId}`)).json.image).toBe(photo)
    const listed = (await call(alex, 'GET', '/events')).json.events.find((e: any) => e.id === eventId)
    expect(listed.image).toBe(photo)
  })

  it('is empty when two people get gifts, when nobody does, or when the recipient has no photo', async () => {
    const two = await birthday(['theo', 'other'])
    expect((await call(two.alex, 'GET', `/events/${two.eventId}`)).json.image).toBeNull()
    const none = await birthday([])
    expect((await call(none.alex, 'GET', `/events/${none.eventId}`)).json.image).toBeNull()
    const bare = await birthday(['theo'])
    await sql`update people set photo_path = null where id = ${bare.theo.id}`
    expect((await call(bare.alex, 'GET', `/events/${bare.eventId}`)).json.image).toBeNull()
  })

  it('applies only to birthdays', async () => {
    const alex = await actor('Alex')
    const theo = await actor('Theo')
    await sql`update people set photo_path = ${photo} where id = ${theo.id}`
    const res = await call(alex, 'POST', '/events', {
      kind: 'anniversary', title: 'Ours', date: '2027-03-14',
      people: [{ name: 'Theo', email: theo.email, getsGifts: true, participates: true }],
    })
    expect((await call(alex, 'GET', `/events/${res.json.id}`)).json.image).toBeNull()
  })
})

describe('a contact given an address while the event is created', () => {
  const create = (alex: Actor, person: unknown) =>
    call(alex, 'POST', '/events', { kind: 'one_time', title: `Gift ${uniq()}`, date: '2027-03-14', people: [person] })

  it('gets the address, takes part and is invited, in the same request', async () => {
    const { alex, zoeId } = await christmas()
    const email = addr('zoe')
    const res = await create(alex, { personId: zoeId, email, getsGifts: true, participates: true })
    expect(res.status).toBe(201)
    expect((await sql`select email from people where id = ${zoeId}`)[0].email).toBe(email)
    expect(await memberRow(res.json.id, zoeId)).toMatchObject({ participates: true, gets_gifts: true })
    expect((await invitations(res.json.id)).map((r) => r.email)).toEqual([email])
  })

  it('becomes the person who already holds the address, as when an address is added to a member', async () => {
    const { alex, ben, zoeId } = await christmas()
    const res = await create(alex, { personId: zoeId, email: ben.email, getsGifts: true, participates: true })
    expect(res.status).toBe(201)
    expect(await memberRow(res.json.id, ben.id)).toMatchObject({ participates: true, gets_gifts: true })
    expect((await sql`select 1 from people where id = ${zoeId}`)).toHaveLength(0)
    expect((await invitations(res.json.id)).map((r) => r.email)).toEqual([ben.email])
  })

  it('refuses an address for someone who already has one or has signed in, and makes nothing', async () => {
    const { alex, ben, zoeId } = await christmas()
    const title = `Refused ${uniq()}`
    const body = (person: unknown) => ({ kind: 'one_time', title, date: '2027-03-14', people: [person] })
    const [{ id: benId }] = await sql`select id from people where lower(email) = lower(${ben.email})`
    expect((await call(alex, 'POST', '/events', body({ personId: benId, email: addr(), participates: true }))).status).toBe(400)
    await sql`update people set auth_user_id = ${randomUUID()} where id = ${zoeId}`
    expect((await call(alex, 'POST', '/events', body({ personId: zoeId, email: addr(), participates: true }))).status).toBe(403)
    expect(await sql`select 1 from events where title = ${title}`).toHaveLength(0)
  })

  it('is refused for an unconfirmed viewer and counts against the daily limit', async () => {
    const { alex, zoeId } = await christmas()
    for (let i = 0; i < 50; i++) await RateLimit.hit(`invite:${alex.id}`, 50, 86400, NOW)
    expect((await create(alex, { personId: zoeId, email: addr(), participates: true })).status).toBe(429)
    expect((await sql`select email from people where id = ${zoeId}`)[0].email).toBeNull()

    const other = await christmas()
    await sql`update auth.users set email_confirmed_at = null where lower(email) = lower(${other.alex.email})`
    expect((await create(other.alex, { personId: other.zoeId, email: addr(), participates: true })).status).toBe(403)
    expect((await sql`select email from people where id = ${other.zoeId}`)[0].email).toBeNull()
  })

  it('names the person whose address is not valid', async () => {
    const { alex, zoeId } = await christmas()
    const byId = await create(alex, { personId: zoeId, email: 'nope', participates: true })
    expect(byId.status).toBe(400)
    expect(byId.json.error).toContain('Zoe')
    const byName = await create(alex, { name: 'Gus', email: 'nope', participates: true })
    expect(byName.status).toBe(400)
    expect(byName.json.error).toContain('Gus')
  })
})
