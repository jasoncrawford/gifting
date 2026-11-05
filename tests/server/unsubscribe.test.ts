import { afterEach, describe, expect, it } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { sql } from '../../server/db.js'
import { oneClickUrl, unsubscribeUrl, type UnsubscribeScope } from '../../server/email/unsubscribe.js'
import { env } from '../../server/env.js'
import { setSignalerForTest, type SignalMessage } from '../../server/realtime/signal.js'
import { christmasFixture } from './helpers/fixtures.js'

const signals: SignalMessage[] = []
afterEach(() => setSignalerForTest())

const tokenOf = (url: string) => new URL(url).searchParams.get('t')!
const get = async (t: string | null) => {
  const res = await app.request(t === null ? '/api/unsubscribe' : `/api/unsubscribe?t=${encodeURIComponent(t)}`)
  return { status: res.status, text: await res.text(), cookie: res.headers.get('set-cookie') }
}
const post = async (t: string, form = true) => {
  const res = await app.request(`/api/unsubscribe?t=${encodeURIComponent(t)}`, {
    method: 'POST',
    headers: form ? { 'content-type': 'application/x-www-form-urlencoded' } : {},
    body: form ? 'List-Unsubscribe=One-Click' : undefined,
  })
  const text = await res.text()
  await backgroundSettled()
  return { status: res.status, text, cookie: res.headers.get('set-cookie') }
}
const subState = async (ideaId: string, personId: string) =>
  (await sql`select state from idea_subscriptions where idea_id = ${ideaId} and person_id = ${personId}`)[0]?.state ?? null
const digestOf = async (eventId: string, personId: string) =>
  (await sql`select digest_on from event_members where event_id = ${eventId} and person_id = ${personId}`)[0].digest_on as boolean
const allOffOf = async (personId: string) => (await sql`select all_email_off from people where id = ${personId}`)[0].all_email_off as boolean
const url = (personId: string, scope: UnsubscribeScope) => tokenOf(unsubscribeUrl(personId, scope))

describe('unsubscribe links', () => {
  it('build the page link and the one-click link from APP_URL', async () => {
    const f = await christmasFixture()
    const page = unsubscribeUrl(f.people.alex.id, { kind: 'all' })
    const one = oneClickUrl(f.people.alex.id, { kind: 'all' })
    expect(page.startsWith(`${env.APP_URL}/unsubscribe?t=`)).toBe(true)
    expect(one.startsWith(`${env.APP_URL}/api/unsubscribe?t=`)).toBe(true)
    expect(tokenOf(page)).toBe(tokenOf(one))
    // Stable: the same link every time, so it can be sent again and never expires.
    expect(unsubscribeUrl(f.people.alex.id, { kind: 'all' })).toBe(page)
    expect(tokenOf(page)).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  })

  it('answer the standard 404 for an altered or malformed link, on GET and POST', async () => {
    const f = await christmasFixture()
    const good = url(f.people.alex.id, { kind: 'all' })
    const [payload, sig] = good.split('.')
    const flipped = sig.slice(0, -2) + (sig.endsWith('AA') ? 'BB' : 'AA')
    const other = url(f.people.sam.id, { kind: 'all' })
    const bad = [`${payload}.${flipped}`, `${other.split('.')[0]}.${sig}`, payload, `${payload}.`, '.', '', 'x.y.z', `${payload}.${sig}x`]
    const standard = await app.request('/api/nowhere')
    const expected = { status: 404, text: await standard.text() }
    for (const t of bad) {
      const g = await get(t)
      expect({ status: g.status, text: g.text }, `GET ${t}`).toEqual(expected)
      const p = await post(t)
      expect({ status: p.status, text: p.text }, `POST ${t}`).toEqual(expected)
    }
    const missing = await get(null)
    expect({ status: missing.status, text: missing.text }).toEqual(expected)
    expect((await get(good)).status).toBe(200)
    expect(await allOffOf(f.people.alex.id)).toBe(false)
  })
})

describe('GET /api/unsubscribe', () => {
  it('says what the link would change and changes nothing', async () => {
    const f = await christmasFixture()
    const { alex, sam } = f.people
    const before = [await subState(f.ideas.scarfForPriya.id, alex.id), await digestOf(f.eventId, alex.id), await allOffOf(alex.id)]
    const idea = await get(url(alex.id, { kind: 'idea', ideaId: f.ideas.scarfForPriya.id }))
    expect(idea.status).toBe(200)
    expect(JSON.parse(idea.text)).toEqual({ kind: 'idea', ideaTitle: 'Wool scarf' })
    expect(JSON.parse((await get(url(sam.id, { kind: 'digest', eventId: f.eventId }))).text)).toEqual({ kind: 'digest', eventTitle: 'Christmas' })
    expect(JSON.parse((await get(url(sam.id, { kind: 'all' }))).text)).toEqual({ kind: 'all' })
    expect(idea.cookie).toBeNull()
    expect([await subState(f.ideas.scarfForPriya.id, alex.id), await digestOf(f.eventId, alex.id), await allOffOf(alex.id)]).toEqual(before)
  })

  it('names no idea the person can no longer see, and no event they are not in', async () => {
    const f = await christmasFixture()
    const { priya, alex } = f.people
    // Priya is the recipient of the scarf, so it is hidden from her; the same body as for an idea that is gone.
    const hidden = await get(url(priya.id, { kind: 'idea', ideaId: f.ideas.scarfForPriya.id }))
    const gone = await get(url(priya.id, { kind: 'idea', ideaId: '00000000-0000-4000-8000-000000000000' }))
    expect(hidden).toEqual(gone)
    expect(JSON.parse(hidden.text)).toEqual({ kind: 'idea' })
    // Her own idea shows no title either: she reads it on her own page.
    expect(JSON.parse((await get(url(priya.id, { kind: 'idea', ideaId: f.ideas.bootsForPriya.id }))).text)).toEqual({ kind: 'idea' })
    // Removed from the event: nothing of it.
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${alex.id}`
    expect(JSON.parse((await get(url(alex.id, { kind: 'digest', eventId: f.eventId }))).text)).toEqual({ kind: 'digest' })
    expect(JSON.parse((await get(url(alex.id, { kind: 'idea', ideaId: f.ideas.scarfForPriya.id }))).text)).toEqual({ kind: 'idea' })
    // Someone who is not in the event at all.
    const [stranger] = await sql`insert into people (name, email) values ('Stranger', ${`s-${Date.now()}@example.test`}) returning id`
    expect(JSON.parse((await get(url(stranger.id, { kind: 'digest', eventId: f.eventId }))).text)).toEqual({ kind: 'digest' })
  })
})

describe('POST /api/unsubscribe', () => {
  it('turns off email about one idea, with the one-click form body, without signing anyone in', async () => {
    const f = await christmasFixture()
    const { alex, sam } = f.people
    const t = url(alex.id, { kind: 'idea', ideaId: f.ideas.scarfForPriya.id })
    expect(await subState(f.ideas.scarfForPriya.id, alex.id)).toBe('on')
    const res = await post(t)
    expect(res.status).toBe(200)
    expect(res.cookie).toBeNull()
    expect(await subState(f.ideas.scarfForPriya.id, alex.id)).toBe('off')
    expect(await subState(f.ideas.scarfForPriya.id, sam.id)).toBe('on')
    // Again, and from the page's button (no form body): the same answer and the same state.
    expect(await post(t, false)).toEqual(res)
    expect(await subState(f.ideas.scarfForPriya.id, alex.id)).toBe('off')
  })

  it('creates the off row for someone who never chose', async () => {
    const f = await christmasFixture()
    const { ruth } = f.people
    await post(url(ruth.id, { kind: 'idea', ideaId: f.ideas.scarfForPriya.id }))
    expect(await subState(f.ideas.scarfForPriya.id, ruth.id)).toBe('off')
  })

  it('turns off one event’s digest, or all email', async () => {
    const f = await christmasFixture()
    const { alex, sam } = f.people
    expect((await post(url(alex.id, { kind: 'digest', eventId: f.eventId }))).status).toBe(200)
    expect(await digestOf(f.eventId, alex.id)).toBe(false)
    expect(await digestOf(f.eventId, sam.id)).toBe(true)
    expect(await allOffOf(alex.id)).toBe(false)
    expect((await post(url(sam.id, { kind: 'all' }))).status).toBe(200)
    expect(await allOffOf(sam.id)).toBe(true)
    expect(await digestOf(f.eventId, sam.id)).toBe(true)
    expect((await post(url(sam.id, { kind: 'all' }))).status).toBe(200)
    expect(await allOffOf(sam.id)).toBe(true)
  })

  it('answers a removed person, a deleted idea and a deleted account with the same bytes as a success, changing nothing', async () => {
    const f = await christmasFixture()
    const { alex, sam, ruth, walt } = f.people
    const ok = await post(url(sam.id, { kind: 'all' }))
    // A deleted idea.
    const deletedIdea = '00000000-0000-4000-8000-000000000001'
    expect(await post(url(alex.id, { kind: 'idea', ideaId: deletedIdea }))).toEqual(ok)
    expect(await sql`select 1 from idea_subscriptions where idea_id = ${deletedIdea}`).toHaveLength(0)
    // A removed person's digest.
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${ruth.id}`
    expect(await post(url(ruth.id, { kind: 'digest', eventId: f.eventId }))).toEqual(ok)
    // A person who has gone: nothing is written for them.
    await sql`update people set deleted_at = now() where id = ${walt.id}`
    expect(await post(url(walt.id, { kind: 'all' }))).toEqual(ok)
    expect(await allOffOf(walt.id)).toBe(false)
    // A person who never existed.
    expect(await post(url('00000000-0000-4000-8000-000000000002', { kind: 'all' }))).toEqual(ok)
    // The recipient has no subscription to their own idea, and gets none made.
    expect(await post(url(f.people.priya.id, { kind: 'idea', ideaId: f.ideas.scarfForPriya.id }))).toEqual(ok)
    expect(await subState(f.ideas.scarfForPriya.id, f.people.priya.id)).toBeNull()
  })

  it('sends no live-update signal and no mail', async () => {
    const f = await christmasFixture()
    setSignalerForTest(async (m) => void signals.push(...m))
    signals.length = 0
    const outbox = async () => (await sql`select count(*)::int as n from email_outbox`)[0].n
    const before = await outbox()
    await post(url(f.people.alex.id, { kind: 'idea', ideaId: f.ideas.scarfForPriya.id }))
    await post(url(f.people.alex.id, { kind: 'digest', eventId: f.eventId }))
    await post(url(f.people.alex.id, { kind: 'all' }))
    expect(signals).toEqual([])
    expect(await outbox()).toBe(before)
  })
})
