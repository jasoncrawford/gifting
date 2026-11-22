import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { setClockForTest } from '../../server/clock.js'
import { sql } from '../../server/db.js'
import { setMailerForTest } from '../../server/email/mailer.js'
import { setSignalerForTest } from '../../server/realtime/signal.js'
import { addDays } from '../../shared/calendar/dates.js'
import { bearer, tokenFor } from './helpers/auth.js'
import { christmasFixture, CHRISTMAS, type Fixture } from './helpers/fixtures.js'

afterEach(() => {
  setClockForTest()
  setMailerForTest(null)
  setSignalerForTest()
})

// A finished occasion is read-only. The fixture's occurrence is on CHRISTMAS.
const NEXT_DAY = addDays(CHRISTMAS, 1)
const AFTER = new Date(`${NEXT_DAY}T15:00:00Z`)
const DAY_OF = new Date(`${CHRISTMAS}T20:00:00Z`)
const CLOSED = { error: "This occasion has passed, so it can't be changed." }

type Any = Fixture<string, string>
async function setup() {
  setMailerForTest(async () => ({ id: randomUUID() }))
  setSignalerForTest(async () => {})
  const f: Any = await christmasFixture()
  const t: Record<string, string> = {}
  for (const k of ['alex', 'priya', 'sam']) t[k] = await tokenFor(f.people[k])
  return { f, t }
}

async function call(token: string, method: string, path: string, body?: unknown, when = AFTER) {
  setClockForTest(() => when)
  try {
    const res = await app.request(`/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...bearer(token) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    await backgroundSettled()
    return { status: res.status, text }
  } finally {
    setClockForTest()
  }
}

const counts = async (f: Any) => ({
  ideas: (await sql`select count(*)::int as n from ideas where occurrence_id = ${f.occurrenceId}`)[0].n,
  comments: (await sql`select count(*)::int as n from comments c join ideas i on i.id = c.idea_id where i.occurrence_id = ${f.occurrenceId} and c.deleted_at is null`)[0].n,
  state: await sql`select id, title, decision, withdrawn_at, group_position, recipient_position from ideas where occurrence_id = ${f.occurrenceId} order by id`,
  subs: (await sql`select count(*)::int as n from idea_subscriptions s join ideas i on i.id = s.idea_id where i.occurrence_id = ${f.occurrenceId}`)[0].n,
  bodies: await sql`select c.id, c.body, c.deleted_at from comments c join ideas i on i.id = c.idea_id where i.occurrence_id = ${f.occurrenceId} order by c.id`,
})

// Each write, as someone who can see the idea it concerns. Nothing here may change anything.
type Write = { name: string; as: string; method: string; path: (f: Any) => string; body?: (f: Any) => unknown }
const GROUP_WRITES: Write[] = [
  { name: 'suggest an idea', as: 'alex', method: 'POST', path: (f) => `/occurrences/${f.occurrenceId}/ideas`, body: (f) => ({ recipientId: f.people.sam.id, title: 'Too late' }) },
  { name: 'rename', as: 'alex', method: 'PATCH', path: (f) => `/ideas/${f.ideas.scarfForPriya.id}`, body: () => ({ title: 'Renamed' }) },
  { name: 'reorder', as: 'alex', method: 'POST', path: (f) => `/ideas/${f.ideas.scarfForPriya.id}/move`, body: (f) => ({ beforeId: f.ideas.bootsForPriya.id }) },
  { name: 'decide', as: 'alex', method: 'PUT', path: (f) => `/ideas/${f.ideas.scarfForPriya.id}/decision`, body: () => ({ decision: 'no', giverIds: [] }) },
  { name: 'delete', as: 'alex', method: 'DELETE', path: (f) => `/ideas/${f.ideas.scarfForPriya.id}` },
  { name: 'comment', as: 'alex', method: 'POST', path: (f) => `/ideas/${f.ideas.scarfForPriya.id}/comments`, body: () => ({ body: 'Too late' }) },
  { name: 'edit a comment', as: 'alex', method: 'PATCH', path: (f) => `/comments/${f.ideas.scarfForPriya.commentIds[0]}`, body: () => ({ body: 'Edited' }) },
  { name: 'delete a comment', as: 'alex', method: 'DELETE', path: (f) => `/comments/${f.ideas.scarfForPriya.commentIds[0]}` },
  { name: 'ask for an upload', as: 'alex', method: 'POST', path: () => '/uploads', body: (f) => ({ ideaId: f.ideas.scarfForPriya.id, contentType: 'image/png', size: 100 }) },
  { name: 'change a subscription', as: 'alex', method: 'PUT', path: (f) => `/ideas/${f.ideas.scarfForPriya.id}/subscription`, body: () => ({ on: false }) },
]
// What the recipient may do on her own idea, which she can see. (Deciding and subscribing aren't hers to do at all.)
const OWN_WRITES: Write[] = [
  { name: 'rename her own', as: 'priya', method: 'PATCH', path: (f) => `/ideas/${f.ideas.bootsForPriya.id}`, body: () => ({ title: 'Renamed' }) },
  { name: 'reorder her own', as: 'priya', method: 'POST', path: (f) => `/ideas/${f.ideas.bootsForPriya.id}/move`, body: (f) => ({ beforeId: f.ideas.bootsForPriya.id }) },
  { name: 'change her mind', as: 'priya', method: 'POST', path: (f) => `/ideas/${f.ideas.bootsForPriya.id}/withdraw` },
  { name: 'put it back', as: 'priya', method: 'POST', path: (f) => `/ideas/${f.ideas.bootsForPriya.id}/restore` },
  { name: 'add a note', as: 'priya', method: 'POST', path: (f) => `/ideas/${f.ideas.bootsForPriya.id}/comments`, body: () => ({ body: 'Too late' }) },
  { name: 'edit her note', as: 'priya', method: 'PATCH', path: (f) => `/comments/${f.ideas.bootsForPriya.commentIds[0]}`, body: () => ({ body: 'Edited' }) },
  { name: 'delete her note', as: 'priya', method: 'DELETE', path: (f) => `/comments/${f.ideas.bootsForPriya.commentIds[0]}` },
  { name: 'ask for an upload', as: 'priya', method: 'POST', path: () => '/uploads', body: (f) => ({ ideaId: f.ideas.bootsForPriya.id, contentType: 'image/png', size: 100 }) },
  { name: 'suggest an idea for herself', as: 'priya', method: 'POST', path: (f) => `/occurrences/${f.occurrenceId}/ideas`, body: (f) => ({ recipientId: f.people.priya.id, title: 'Too late' }) },
  { name: 'delete her own', as: 'priya', method: 'DELETE', path: (f) => `/ideas/${f.ideas.bootsForPriya.id}` },
]

describe('past occurrences are read-only', () => {
  it.each(GROUP_WRITES)('refuses to $name with a 409, and changes nothing', async (w) => {
    const { f, t } = await setup()
    const before = await counts(f)
    const res = await call(t[w.as], w.method, w.path(f), w.body?.(f))
    expect(res.status).toBe(409)
    expect(JSON.parse(res.text)).toEqual(CLOSED)
    expect(await counts(f)).toEqual(before)
  })

  it.each(OWN_WRITES)('refuses to $name on her own past idea with a 409, and changes nothing', async (w) => {
    const { f, t } = await setup()
    const before = await counts(f)
    const res = await call(t[w.as], w.method, w.path(f), w.body?.(f))
    expect(res.status).toBe(409)
    expect(JSON.parse(res.text)).toEqual(CLOSED)
    expect(await counts(f)).toEqual(before)
    expect((await sql`select count(*)::int as n from email_outbox where person_id = ${f.people.priya.id}`)[0].n).toBe(0)
  })

  it('answers a hidden past idea exactly as an unknown id, for every write, and a 409 only to someone who could see it', async () => {
    const { f, t } = await setup()
    // Priya can't see the scarf. Every write aimed at it looks the same as one aimed at nothing.
    const hiddenId = f.ideas.scarfForPriya.id
    const unknown = randomUUID()
    const hiddenComment = f.ideas.scarfForPriya.commentIds[0]
    const swap = (text: string) => text.replaceAll(hiddenId, unknown).replaceAll(hiddenComment, randomUUID())
    for (const w of GROUP_WRITES.filter((w) => !w.path(f).startsWith('/occurrences'))) {
      const real = await call(t.priya, w.method, w.path(f), w.body?.(f))
      const fake = await call(t.priya, w.method, swap(w.path(f)), w.body ? JSON.parse(swap(JSON.stringify(w.body(f)))) : undefined)
      expect(real.status, w.name).toBe(404)
      expect(real, w.name).toEqual(fake)
    }
    // Changing one's mind is a write of the recipient's own, so for anyone else it is the same nothing.
    for (const verb of ['withdraw', 'restore']) {
      const real = await call(t.priya, 'POST', `/ideas/${hiddenId}/${verb}`)
      const fake = await call(t.priya, 'POST', `/ideas/${unknown}/${verb}`)
      expect(real.status, verb).toBe(404)
      expect(real, verb).toEqual(fake)
    }
    // An outsider-to-the-event gets the same: not a member, not a 409.
    const [outsider] = await sql`insert into people (name, email) values ('Out', ${`out-${randomUUID().slice(0, 8)}@example.test`}) returning id`
    const out = await tokenFor({ id: outsider.id })
    expect((await call(out, 'POST', `/occurrences/${f.occurrenceId}/ideas`, { recipientId: f.people.sam.id, title: 'x' })).status).toBe(404)
    expect((await call(out, 'PATCH', `/ideas/${f.ideas.bootsForPriya.id}`, { title: 'x' })).status).toBe(404)
    // The upload route too, which has the idea in its body.
    const real = await call(t.priya, 'POST', '/uploads', { ideaId: hiddenId, contentType: 'image/png', size: 5 })
    const fake = await call(t.priya, 'POST', '/uploads', { ideaId: unknown, contentType: 'image/png', size: 5 })
    expect(real.status).toBe(404)
    expect(real).toEqual(fake)
  })

  it('still reads: a past idea, its comments and the event view are all available', async () => {
    const { f, t } = await setup()
    expect((await call(t.alex, 'GET', `/ideas/${f.ideas.scarfForPriya.id}`)).status).toBe(200)
    expect((await call(t.alex, 'GET', `/ideas/${f.ideas.scarfForPriya.id}/comments`)).status).toBe(200)
    expect((await call(t.alex, 'GET', `/occurrences/${f.occurrenceId}/view`)).status).toBe(200)
    expect((await call(t.alex, 'GET', `/ideas/${f.ideas.scarfForPriya.id}/subscription`)).status).toBe(200)
  })

  it('is open on the day itself, up to the end of that day in New York', async () => {
    const { f, t } = await setup()
    const rename = (title: string, when: Date) => call(t.alex, 'PATCH', `/ideas/${f.ideas.scarfForPriya.id}`, { title }, when)
    expect((await rename('On the day', DAY_OF)).status).toBe(200)
    // 04:59 UTC on the 26th is 23:59 on the 25th in New York.
    expect((await rename('Last minute', new Date(`${NEXT_DAY}T04:59:00Z`))).status).toBe(200)
    expect((await rename('Next day', new Date(`${NEXT_DAY}T05:00:00Z`))).status).toBe(409)
    expect((await sql`select title from ideas where id = ${f.ideas.scarfForPriya.id}`)[0].title).toBe('Last minute')
    expect((await call(t.alex, 'POST', `/occurrences/${f.occurrenceId}/ideas`, { recipientId: f.people.sam.id, title: 'Still open' }, DAY_OF)).status).toBe(201)
    expect((await call(t.priya, 'POST', `/ideas/${f.ideas.bootsForPriya.id}/comments`, { body: 'A note on the day' }, DAY_OF)).status).toBe(201)
  })

  it('leaves a later occurrence of the same event writable', async () => {
    const { f, t } = await setup()
    const [next] = await sql`insert into occurrences (event_id, date) values (${f.eventId}, ${addDays(CHRISTMAS, 365)}) returning id`
    const res = await call(t.alex, 'POST', `/occurrences/${next.id}/ideas`, { recipientId: f.people.sam.id, title: 'Next year' })
    expect(res.status).toBe(201)
    expect((await call(t.alex, 'POST', `/occurrences/${f.occurrenceId}/ideas`, { recipientId: f.people.sam.id, title: 'Last year' })).status).toBe(409)
  })
})
