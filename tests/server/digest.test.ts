import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { avatarColorIndex } from '../../shared/avatar.js'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { setClockForTest } from '../../server/clock.js'
import { sql, withTx } from '../../server/db.js'
import { digestFor } from '../../server/email/digest.js'
import { MailError, setMailerForTest, type OutgoingMail } from '../../server/email/mailer.js'
import { flushOutbox } from '../../server/email/outbox.js'
import { render, type Recipient } from '../../server/email/templates/index.js'
import { oneClickUrl } from '../../server/email/unsubscribe.js'
import { runDigests } from '../../server/jobs/digests.js'
import { runRollover } from '../../server/jobs/rollover.js'
import { Event } from '../../server/models/event.js'
import { MAX_ATTEMPTS } from '../../server/models/outbox.js'
import { Person } from '../../server/models/person.js'
import { ReplyToken } from '../../server/models/reply-token.js'
import { setSignalerForTest } from '../../server/realtime/signal.js'
import { bearer, tokenFor } from './helpers/auth.js'
import { build } from './helpers/fixtures.js'

afterEach(async () => {
  // Nothing queued here is left for another test's flush to send.
  await sql`delete from email_outbox where kind in ('digest', 'reminder')`
  setMailerForTest(null)
  setSignalerForTest()
  setClockForTest()
})

// Every time in here is fixed. The members joined on SINCE0, so a person's first window opens there.
const SINCE0 = new Date('2026-11-01T00:00:00Z')
const at = (day: number, hour = 16) => new Date(Date.UTC(2026, 10, day, hour))
// The daily run: 14:00 UTC.
const RUN = (day: number) => at(day, 14)
// Where its window ends: a minute before, so activity still being committed is left for the next one.
const UNTIL = (day: number) => new Date(RUN(day).getTime() - 60_000)

type Key = 'alex' | 'priya' | 'sam' | 'walt' | 'zoe'

async function world() {
  const f = await build({
    title: 'Christmas',
    kind: 'christmas',
    date: '2026-12-25',
    creator: 'alex',
    members: {
      alex: { name: 'Alex', getsGifts: true, participates: true },
      priya: { name: 'Priya', getsGifts: true, participates: true },
      sam: { name: 'Sam', getsGifts: true, participates: true },
      walt: { name: 'Walt', getsGifts: false, participates: true },
      zoe: { name: 'Zoe', getsGifts: true, participates: false, email: false },
    },
    ideas: {},
  })
  await sql`update event_members set created_at = ${SINCE0} where event_id = ${f.eventId}`
  const tokens: Record<string, string> = {}
  for (const k of ['alex', 'priya', 'sam', 'walt'] as const) tokens[k] = await tokenFor(f.people[k])
  return { f, tokens, p: (k: Key) => f.people[k].id }
}
type W = Awaited<ReturnType<typeof world>>

// The jobs only look at this world's event, so the rest of the test database is left alone.
const digests = (w: W, now: Date, opts: { deadline?: number } = {}) => runDigests(now, { eventIds: [w.f.eventId], ...opts })
// Sends this world's unsent mail, and nothing else.
async function flush(w: W, now: Date) {
  const rows = await sql`
    select id from email_outbox where sent_at is null and dropped_at is null and attempts < ${MAX_ATTEMPTS}
      and person_id in ${sql(Object.values(w.f.people).map((p) => p.id))}`
  if (rows.length > 0) await flushOutbox(rows.length, now, { ids: rows.map((r) => r.id) })
}

function capture() {
  const sent: OutgoingMail[] = []
  setMailerForTest(async (m) => {
    sent.push(m)
    return { id: randomUUID() }
  })
  setSignalerForTest(async () => {})
  return sent
}

// A route call with the app's clock set to `when`, so what it logs carries that time.
async function act(w: W, who: Exclude<Key, 'zoe'>, method: string, path: string, body: unknown, when: Date) {
  setClockForTest(() => when)
  try {
    const res = await app.request(`/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...bearer(w.tokens[who]) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    await backgroundSettled()
    if (res.status >= 300) throw new Error(`${method} ${path} -> ${res.status} ${text}`)
    return text ? JSON.parse(text) : {}
  } finally {
    setClockForTest()
  }
}
const addIdea = async (w: W, who: Exclude<Key, 'zoe'>, recipient: Key, title: string, when: Date) =>
  (await act(w, who, 'POST', `/occurrences/${w.f.occurrenceId}/ideas`, { recipientId: w.p(recipient), title }, when)).id as string
const comment = async (w: W, who: Exclude<Key, 'zoe'>, ideaId: string, body: string, when: Date) =>
  (await act(w, who, 'POST', `/ideas/${ideaId}/comments`, { body }, when)).id as string

const recipientOf = (w: W, k: Key): Recipient => ({ id: w.p(k), name: w.f.people[k].name, email: w.f.people[k].email ?? 'x@example.test' })
const payloadOf = (w: W, since: Date, until: Date) => ({ eventId: w.f.eventId, since: since.toISOString(), until: until.toISOString() })
const digestMail = (w: W, k: Key, since: Date, until: Date, now = until) => render('digest', payloadOf(w, since, until), recipientOf(w, k), now)
const contentFor = async (w: W, k: Key, since: Date, until: Date) =>
  digestFor((await Person.get(w.p(k)))!, (await Event.get(w.f.eventId))!, since, until)
const outboxOf = (w: W, k: Key) =>
  sql`select dedupe_key, payload, sent_at, dropped_at, attempts from email_outbox where person_id = ${w.p(k)} and kind = 'digest' order by dedupe_key`
const lastDigest = async (w: W, k: Key) =>
  (await sql`select last_digest_at from event_members where event_id = ${w.f.eventId} and person_id = ${w.p(k)}`)[0].last_digest_at as Date | null

// Where the sign-in links in a mail lead.
const nexts = (html: string) =>
  [...html.matchAll(/href="([^"]*\/l\/[^"]*)"/g)].map((m) => decodeURIComponent(new URL(m[1].replace(/&amp;/g, '&')).searchParams.get('next')!))

// What a mail says once the things that are random per render or per world are taken out.
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
function normalized(m: OutgoingMail | Awaited<ReturnType<typeof render>>): string {
  const { subject, html, text, from, replyTo, headers } = m
  return JSON.stringify({ subject, html, text, from, replyTo, headers })
    .replace(UUID, '<id>')
    // An avatar's color comes from the person's id, so it is random per world as the id is.
    .replace(/#(FF8FAE|D8CBF8|A9E8D2|B9E0FA)/g, '<avatar color>')
    .replace(/\/l\/[A-Za-z0-9_-]+/g, '/l/<token>')
    .replace(/unsubscribe\?t=[A-Za-z0-9_.-]+/g, 'unsubscribe?t=<token>')
    .replace(/reply\+[0-9a-f]{40}/g, 'reply+<token>')
}

describe('what a digest lists', () => {
  it('lists new ideas by recipient, comments, decisions, renames and changes of mind', async () => {
    const w = await world()
    capture()
    const kayak = await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    const bike = await addIdea(w, 'alex', 'alex', 'Bike', at(2, 17))
    await comment(w, 'sam', kayak, 'Rear seat is cheaper', at(3))
    const boots = await addIdea(w, 'priya', 'priya', 'Boots', at(3, 17))
    await comment(w, 'priya', boots, 'Size 8 please', at(4))
    await act(w, 'sam', 'PUT', `/ideas/${kayak}/decision`, { decision: 'yes', giverIds: [w.p('sam'), w.p('priya')] }, at(5))
    await act(w, 'alex', 'POST', `/ideas/${bike}/withdraw`, undefined, at(6))
    await act(w, 'sam', 'PATCH', `/ideas/${kayak}`, { title: 'Sea kayak' }, at(7))

    const content = await contentFor(w, 'walt', SINCE0, at(9))
    expect(content!.sections.map((s) => s.recipient.name)).toEqual(['Alex', 'Priya'])
    const m = await digestMail(w, 'walt', SINCE0, at(9))
    const text = m.text
    expect(text).toContain('Sea kayak')
    expect(text).not.toContain('Kayak\n')
    expect(text).toContain('Sam suggested it')
    expect(text).toContain('Alex added it for themselves')
    expect(text).toContain('Sam: “Rear seat is cheaper”')
    expect(text).toContain('Rear seat is cheaper')
    expect(text).toContain("Priya's note: “Size 8 please”")
    expect(text).toContain('Size 8 please')
    expect(text).toContain('Sam suggested it and decided yes (Sam and Priya giving)')
    expect(text).toMatch(/Bike\n  Alex added it for themselves and changed their mind\n/)
    // The kayak is new in this digest, so it is only ever seen as the sea kayak: its rename says nothing.
    expect(text).not.toContain('renamed')
    // Grouped by who the ideas are for.
    const [alex, priya] = [text.indexOf('Alex\n===='), text.indexOf('Priya\n=====')]
    expect(alex).toBeGreaterThan(-1)
    expect(alex).toBeLessThan(priya)
    expect(alex).toBeLessThan(text.indexOf('Sea kayak'))
    expect(text.indexOf('Sea kayak')).toBeLessThan(priya)
    // No secrecy note on each section: a digest never goes to the person a section is for.
    expect(m.text + m.html).not.toMatch(/secret from|can't see/)
    // The same facts in the html.
    for (const s of ['Sea kayak', 'and changed their mind', "Priya's note", 'Add idea']) expect(m.html).toContain(s)
  })

  it('reports a rename of an idea from an earlier digest, and gives each person one clause', async () => {
    const w = await world()
    capture()
    const kayak = await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    // Walt's last digest went out on the 3rd, so the kayak is old news to him.
    await act(w, 'priya', 'PATCH', `/ideas/${kayak}`, { title: 'Sea kayak' }, at(4))
    await comment(w, 'priya', kayak, 'Two seats?', at(4, 17))
    await act(w, 'sam', 'PUT', `/ideas/${kayak}/decision`, { decision: 'yes', giverIds: [w.p('sam')] }, at(5))
    const { text } = await digestMail(w, 'walt', at(3), at(9))
    expect(text).toContain('Sea kayak\n  Priya renamed it · Sam decided yes (Sam giving)\n  Priya: “Two seats?”')
  })

  it('heads each section with the person’s photo, or their initials on their web avatar color', async () => {
    const w = await world()
    capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    await addIdea(w, 'sam', 'priya', 'Boots', at(2))
    await sql`update people set photo_path = 'https://photos.example.test/alex.jpg' where id = ${w.p('alex')}`
    await sql`update people set name = 'Priya Patel' where id = ${w.p('priya')}`
    const { html } = await digestMail(w, 'walt', SINCE0, at(9))
    expect(html).toContain('<img src="https://photos.example.test/alex.jpg" alt="A"')
    const colors = ['#FF8FAE', '#D8CBF8', '#A9E8D2', '#B9E0FA']
    const priya = colors[avatarColorIndex(w.p('priya'))]
    expect(html).toMatch(new RegExp(`bgcolor="${priya}"[^>]*>PP</td>`))
    // The heading still calls her by her short name.
    expect(html).toMatch(/>Priya<\/td>/)
    expect(html).not.toContain('For Priya')
  })

  it('gives every idea a Reply link and every recipient an Add an idea link, both signing the person in', async () => {
    const w = await world()
    capture()
    const kayak = await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    const boots = await addIdea(w, 'priya', 'priya', 'Boots', at(3))
    const m = await digestMail(w, 'walt', SINCE0, at(9))
    const to = nexts(m.html)
    expect(to).toContain(`/ideas/${kayak}#reply`)
    expect(to).toContain(`/ideas/${boots}#reply`)
    expect(to).toContain(`/events/${w.f.eventId}#add-${w.p('alex')}`)
    expect(to).toContain(`/events/${w.f.eventId}#add-${w.p('priya')}`)
    // Walt sees no section for Sam, who has no ideas, so there is no link to add one for Sam here.
    expect(to).not.toContain(`/events/${w.f.eventId}#add-${w.p('sam')}`)
    expect(m.text).toContain('Reply:')
    expect(m.text).toContain('Add an idea for Alex')
    expect(m.text).toContain('Add an idea for Priya')
    // The links in the text are the same sign-in links.
    expect(m.text.match(/\/l\/[A-Za-z0-9_-]+\?next=/g)!.length).toBeGreaterThanOrEqual(4)
  })

  it('leaves out comments and changes of mind the person received by email, queued ones included', async () => {
    const w = await world()
    capture()
    const bike = await addIdea(w, 'alex', 'alex', 'Bike', at(2))
    const kayak = await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    // Walt joins both threads, so he is emailed what comes next.
    await comment(w, 'walt', kayak, 'WALT-OWN-COMMENT', at(3))
    await comment(w, 'walt', bike, 'Nice bike', at(3, 17))
    const sentOne = await comment(w, 'sam', kayak, 'SENT-BY-EMAIL', at(4))
    const queued = await comment(w, 'sam', kayak, 'QUEUED-NOT-SENT', at(4, 17))
    const dropped = await comment(w, 'sam', kayak, 'DROPPED-NEVER-SENT', at(5))
    const gone = await comment(w, 'sam', kayak, 'DELETED-SINCE', at(5, 17))
    await act(w, 'sam', 'DELETE', `/comments/${gone}`, undefined, at(6))
    await act(w, 'alex', 'POST', `/ideas/${bike}/withdraw`, undefined, at(7))
    await act(w, 'alex', 'POST', `/ideas/${bike}/restore`, undefined, at(8))

    const key = (id: string) => `comment:${id}:${w.p('walt')}`
    const row = async (k: string) => (await sql`select sent_at, dropped_at from email_outbox where dedupe_key = ${k}`)[0]
    expect((await row(key(sentOne))).sent_at).not.toBeNull()
    await sql`update email_outbox set sent_at = null where dedupe_key = ${key(queued)}`
    await sql`update email_outbox set sent_at = null, dropped_at = ${at(5)} where dedupe_key = ${key(dropped)}`
    // The change of mind to Walt went out; put the restore back in the queue as unsent, and the withdraw as dropped.
    const changes = await sql`select dedupe_key, payload from email_outbox where person_id = ${w.p('walt')} and kind = 'change_of_mind' order by created_at`
    expect(changes).toHaveLength(2)
    const withdraw = changes.find((c) => c.payload.restored === false)!
    const restore = changes.find((c) => c.payload.restored === true)!
    await sql`update email_outbox set sent_at = null, dropped_at = ${at(8)} where dedupe_key = ${withdraw.dedupe_key}`
    await sql`update email_outbox set sent_at = null, dropped_at = null where dedupe_key = ${restore.dedupe_key}`

    const m = await digestMail(w, 'walt', SINCE0, at(9))
    expect(m.text).toContain('DROPPED-NEVER-SENT')
    for (const gone of ['WALT-OWN-COMMENT', 'Nice bike', 'SENT-BY-EMAIL', 'QUEUED-NOT-SENT', 'DELETED-SINCE']) expect(m.text).not.toContain(gone)
    // The withdrawal was never delivered, so it is reported; the restore is on its way, so it is not.
    expect(m.text).toContain('Alex added it for themselves and changed their mind')
    expect(m.text).not.toContain('put it back')
    // A row that ran out of attempts will never send, so it doesn't count as received.
    await sql`update email_outbox set dropped_at = null, attempts = ${MAX_ATTEMPTS} where dedupe_key = ${restore.dedupe_key}`
    expect((await digestMail(w, 'walt', SINCE0, at(9))).text).toContain('and put it back on their list')
  })

  it('has nothing for someone whose own activity is all there is, or when nothing visible happened', async () => {
    const w = await world()
    capture()
    const mine = await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    await comment(w, 'sam', mine, 'Mine', at(3))
    await act(w, 'sam', 'PUT', `/ideas/${mine}/decision`, { decision: 'yes', giverIds: [] }, at(4))
    expect(await contentFor(w, 'sam', SINCE0, at(9))).toBeNull()
    expect(await contentFor(w, 'walt', SINCE0, at(9))).not.toBeNull()
    // Nothing at all, and a window that opens after everything.
    expect(await contentFor(w, 'walt', at(8), at(9))).toBeNull()
    // Not a participant: nothing.
    expect(await contentFor(w, 'zoe', SINCE0, at(9))).toBeNull()
    await expect(digestMail(w, 'sam', SINCE0, at(9))).rejects.toThrow()
  })

  it('uses current titles, leaves out ideas since deleted, and never lists a deletion', async () => {
    const w = await world()
    capture()
    const a = await addIdea(w, 'sam', 'alex', 'Old name', at(2))
    await act(w, 'sam', 'PATCH', `/ideas/${a}`, { title: 'New name' }, at(3))
    const b = await addIdea(w, 'sam', 'priya', 'Doomed gift', at(2))
    await comment(w, 'sam', b, 'About the doomed gift', at(3))
    await act(w, 'sam', 'DELETE', `/ideas/${b}`, undefined, at(4))
    const m = await digestMail(w, 'walt', SINCE0, at(9))
    expect(m.text).toContain('New name')
    expect(m.text).not.toContain('Old name')
    expect(m.text).not.toContain('Doomed gift')
    expect(m.text).not.toContain('doomed')
    // The deletion is in the log, without the title, and still isn't a digest.
    expect((await sql`select details from activity_log where kind = 'deleted' and event_id = ${w.f.eventId}`)[0].details.title).toBeUndefined()
    // Only the deletion, by someone else, for someone else: Walt has nothing to read.
    const c = await addIdea(w, 'sam', 'alex', 'Short lived', at(10))
    await act(w, 'sam', 'DELETE', `/ideas/${c}`, undefined, at(11))
    expect(await contentFor(w, 'walt', at(9, 20), at(12))).toBeNull()
  })

  it('shows the recipient a note as a note, and never the group’s comments on her own idea', async () => {
    const w = await world()
    capture()
    const boots = await addIdea(w, 'priya', 'priya', 'Boots', at(2))
    await comment(w, 'priya', boots, 'NOTE-FROM-PRIYA', at(3))
    await comment(w, 'alex', boots, 'GROUP-COMMENT-ON-HER-IDEA', at(4))
    const forWalt = await digestMail(w, 'walt', SINCE0, at(9))
    expect(forWalt.text).toContain("Priya's note: “NOTE-FROM-PRIYA”")
    expect(forWalt.text).toContain('NOTE-FROM-PRIYA')
    expect(forWalt.text).toContain('Alex: “GROUP-COMMENT-ON-HER-IDEA”')
    expect(forWalt.text).toContain('GROUP-COMMENT-ON-HER-IDEA')
    // Priya's digest has nothing: her note is her own and the comment is hidden from her.
    expect(await contentFor(w, 'priya', SINCE0, at(9))).toBeNull()
  })

  it('does not use activity from before the person’s last digest, or after the window', async () => {
    const w = await world()
    capture()
    await addIdea(w, 'sam', 'alex', 'Early', at(2))
    await addIdea(w, 'sam', 'alex', 'Inside', at(5))
    await addIdea(w, 'sam', 'alex', 'Late', at(8))
    const m = await digestMail(w, 'walt', at(3), at(6))
    expect(m.text).toContain('Inside')
    expect(m.text).not.toContain('Early')
    expect(m.text).not.toContain('Late')
  })
})

describe('secrecy: activity hidden from Priya changes nothing she gets', () => {
  // The same visible story in two worlds. Only the first also has activity Priya can't see.
  async function story(withHidden: boolean, sent: OutgoingMail[]) {
    const w = await world()
    const boots = await addIdea(w, 'priya', 'priya', 'Boots', at(1))
    const hide = async (day: number) => {
      if (!withHidden) return
      const scarf = await addIdea(w, 'sam', 'priya', `Scarf ${day}`, at(day))
      await comment(w, 'alex', scarf, `Alex on the scarf ${day}`, at(day, 17))
      await act(w, 'walt', 'PUT', `/ideas/${scarf}/decision`, { decision: 'yes', giverIds: [w.p('sam')] }, at(day, 18))
      await comment(w, 'sam', boots, `Hidden comment on her own idea ${day}`, at(day, 19))
      await act(w, 'walt', 'PUT', `/ideas/${boots}/decision`, { decision: 'no' }, at(day, 20))
      await act(w, 'sam', 'PATCH', `/ideas/${scarf}`, { title: `Scarf renamed ${day}` }, at(day, 21))
      await act(w, 'sam', 'DELETE', `/ideas/${scarf}`, undefined, at(day, 22))
    }
    const visible = async (day: number) => {
      const k = await addIdea(w, 'alex', 'sam', `Kayak ${day}`, at(day))
      await comment(w, 'walt', k, `Walt agrees ${day}`, at(day, 17))
      await act(w, 'walt', 'PUT', `/ideas/${k}/decision`, { decision: 'yes', giverIds: [w.p('alex')] }, at(day, 18))
    }
    const day = async (n: number) => {
      await digests(w, RUN(n))
      await flush(w, RUN(n))
    }
    const priyaMail = () => sent.filter((m) => m.to === w.f.people.priya.email)
    return { w, hide, visible, day, priyaMail }
  }

  it('sends the same bytes with and without it, and sends nothing when only hidden things happened', async () => {
    const sent = capture()
    const withIt = await story(true, sent)
    const without = await story(false, sent)
    const both = [withIt, without]

    // Day 2 (hidden only): no digest for her, no row, no change to last_digest_at.
    for (const s of both) await s.hide(2)
    for (const s of both) await s.day(3)
    for (const s of both) {
      expect(s.priyaMail()).toHaveLength(0)
      expect(await outboxOf(s.w, 'priya')).toHaveLength(0)
      expect(await lastDigest(s.w, 'priya')).toBeNull()
    }

    // Day 4: visible and hidden together.
    for (const s of both) {
      await s.visible(4)
      await s.hide(4)
    }
    for (const s of both) await s.day(5)
    expect(withIt.priyaMail()).toHaveLength(1)
    expect(without.priyaMail()).toHaveLength(1)
    expect(normalized(withIt.priyaMail()[0])).toBe(normalized(without.priyaMail()[0]))
    expect(withIt.priyaMail()[0].text).toContain('Kayak 4')
    expect(withIt.priyaMail()[0].text).not.toMatch(/Scarf|Hidden comment|doomed/)
    expect(await lastDigest(withIt.w, 'priya')).toEqual(UNTIL(5))
    expect(await lastDigest(without.w, 'priya')).toEqual(UNTIL(5))
    // The hidden activity is real: the people who may read it do (Walt reads about the scarf).
    expect(sent.filter((m) => m.to === withIt.w.f.people.walt.email).map((m) => m.text).join('\n')).toContain('Hidden comment on her own idea 4')
    expect(sent.filter((m) => m.to === without.w.f.people.walt.email).map((m) => m.text).join('\n')).not.toContain('Scarf')

    // Day 6 (hidden only again): still nothing, and last_digest_at is where it was.
    for (const s of both) await s.hide(6)
    for (const s of both) await s.day(7)
    for (const s of both) {
      expect(s.priyaMail()).toHaveLength(1)
      expect(await outboxOf(s.w, 'priya')).toHaveLength(1)
      expect(await lastDigest(s.w, 'priya')).toEqual(UNTIL(5))
    }

    // Day 8: visible again; the window opened on day 5, so hidden activity of day 6 is inside it.
    for (const s of both) {
      await s.visible(8)
      await s.hide(8)
    }
    for (const s of both) await s.day(9)
    expect(withIt.priyaMail()).toHaveLength(2)
    expect(without.priyaMail()).toHaveLength(2)
    expect(normalized(withIt.priyaMail()[1])).toBe(normalized(without.priyaMail()[1]))
    expect(withIt.priyaMail()[1].text).toContain('Kayak 8')
    expect(withIt.priyaMail()[1].text).not.toContain('Kayak 4')
    expect(await lastDigest(withIt.w, 'priya')).toEqual(UNTIL(9))
    expect((await outboxOf(withIt.w, 'priya')).map((r) => r.payload)).toEqual((await outboxOf(without.w, 'priya')).map((r) => ({ ...r.payload, eventId: withIt.w.f.eventId })))
  })

  it('has the same content from digestFor, hidden activity or not', async () => {
    const sent = capture()
    const a = await story(true, sent)
    const b = await story(false, sent)
    for (const s of [a, b]) {
      await s.visible(3)
      await s.hide(3)
    }
    const json = async (s: typeof a) => JSON.stringify(await contentFor(s.w, 'priya', SINCE0, at(10))).replace(UUID, '<id>')
    expect(await json(a)).toBe(await json(b))
    expect(await json(a)).toContain('Kayak 3')
  })
})

describe('sending', () => {
  it('queues one digest a person a day, renders it at send time, and moves last_digest_at only when it is sent', async () => {
    const w = await world()
    const sent = capture()
    const kayak = await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    await comment(w, 'sam', kayak, 'It is red', at(3))
    sent.length = 0

    const first = await digests(w, RUN(10))
    expect(first.done).toBe(true)
    const rows = await outboxOf(w, 'walt')
    expect(rows).toHaveLength(1)
    expect(rows[0].dedupe_key).toBe(`digest:${w.p('walt')}:${w.f.eventId}:2026-11-10`)
    expect(rows[0].payload).toEqual({ eventId: w.f.eventId, since: SINCE0.toISOString(), until: UNTIL(10).toISOString() })
    // The content isn't stored: only the window.
    expect(JSON.stringify(rows[0].payload)).not.toMatch(/Kayak|red/)
    expect(await lastDigest(w, 'walt')).toBeNull()
    // Sam did it all himself, so he has nothing to read.
    expect(await outboxOf(w, 'sam')).toHaveLength(0)

    // Running again the same day queues nothing more.
    await digests(w, RUN(10))
    await digests(w, new Date(RUN(10).getTime() + 3600_000))
    expect(await outboxOf(w, 'walt')).toHaveLength(1)

    await flush(w, RUN(10))
    const walt = sent.filter((m) => m.to === w.f.people.walt.email)
    expect(walt).toHaveLength(1)
    expect(await lastDigest(w, 'walt')).toEqual(UNTIL(10))
    expect(walt[0].text).toContain('Kayak')
    expect(walt[0].from).toMatch(/Under Wraps/)
    expect(walt[0].headers!['List-Unsubscribe']).toBe(`<${oneClickUrl(w.p('walt'), { kind: 'digest', eventId: w.f.eventId })}>`)
    expect(walt[0].headers!['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
    expect(walt[0].replyTo).toBe(`reply+${await ReplyToken.forDigest(w.p('walt'))}@mail.localhost`)
    expect(walt[0].text).toContain('/unsubscribe?t=')

    // Flushing again, or a later run the same day, sends nothing.
    await flush(w, RUN(10))
    await digests(w, new Date(RUN(10).getTime() + 7200_000))
    await flush(w, RUN(10))
    expect(sent.filter((m) => m.to === w.f.people.walt.email)).toHaveLength(1)
    // And the next day has nothing new to say.
    await digests(w, RUN(11))
    expect(await outboxOf(w, 'walt')).toHaveLength(1)
  })

  it('does not queue for digest off, all email off, a bouncing address or someone who left', async () => {
    const w = await world()
    capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    await sql`update event_members set digest_on = false where event_id = ${w.f.eventId} and person_id = ${w.p('walt')}`
    await sql`update people set all_email_off = true where id = ${w.p('priya')}`
    await sql`update people set email_status = 'bounced' where id = ${w.p('alex')}`
    await digests(w, RUN(10))
    for (const k of ['walt', 'priya', 'alex'] as const) expect(await outboxOf(w, k), k).toHaveLength(0)
    for (const k of ['walt', 'priya', 'alex'] as const) expect(await lastDigest(w, k), k).toBeNull()
    // Turning it back on later brings what piled up.
    await sql`update event_members set digest_on = true where event_id = ${w.f.eventId} and person_id = ${w.p('walt')}`
    await digests(w, RUN(11))
    expect(await outboxOf(w, 'walt')).toHaveLength(1)
    // A deleted event gets none.
    await sql`update events set deleted_at = now() where id = ${w.f.eventId}`
    await sql`update people set all_email_off = false where id = ${w.p('priya')}`
    await digests(w, RUN(12))
    expect(await outboxOf(w, 'priya')).toHaveLength(0)
  })

  it('loses nothing when a send fails, and a retry cannot send twice', async () => {
    const w = await world()
    const sent = capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    sent.length = 0
    let fail = true
    setMailerForTest(async (m) => {
      if (fail) throw new MailError('provider down', 'internal_server_error')
      sent.push(m)
      return { id: randomUUID() }
    })
    await digests(w, RUN(10))
    await flush(w, RUN(10))
    expect((await outboxOf(w, 'walt'))[0]).toMatchObject({ sent_at: null, dropped_at: null, attempts: 1 })
    expect(await lastDigest(w, 'walt')).toBeNull()
    // A second day's run doesn't pile a second digest on a pending one.
    await digests(w, RUN(11))
    expect(await outboxOf(w, 'walt')).toHaveLength(1)

    fail = false
    await flush(w, RUN(11))
    await flush(w, RUN(11))
    expect(sent.filter((m) => m.to === w.f.people.walt.email)).toHaveLength(1)
    expect(sent[0].text).toContain('Kayak')
    expect(await lastDigest(w, 'walt')).toEqual(UNTIL(10))
    // Activity since the first window is waiting for the next digest, and the old is not repeated.
    await addIdea(w, 'sam', 'alex', 'Canoe', at(11, 20))
    await digests(w, RUN(12))
    await flush(w, RUN(12))
    const next = sent.filter((m) => m.to === w.f.people.walt.email)
    expect(next).toHaveLength(2)
    expect(next[1].text).toContain('Canoe')
    expect(next[1].text).not.toContain('Kayak')
  })

  it('gives a digest that gave up its attempts back to the next day, with nothing lost', async () => {
    const w = await world()
    const sent = capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    sent.length = 0
    setMailerForTest(async () => {
      throw new MailError('provider down', 'internal_server_error')
    })
    await digests(w, RUN(10))
    for (let i = 0; i <= MAX_ATTEMPTS; i++) {
      await flush(w, RUN(10))
      await sql`update email_outbox set next_attempt_at = null where kind = 'digest'`
    }
    expect((await outboxOf(w, 'walt'))[0].attempts).toBe(MAX_ATTEMPTS)
    setMailerForTest(async (m) => {
      sent.push(m)
      return { id: randomUUID() }
    })
    await digests(w, RUN(11))
    expect(await outboxOf(w, 'walt')).toHaveLength(2)
    await flush(w, RUN(11))
    expect(sent.filter((m) => m.to === w.f.people.walt.email)[0].text).toContain('Kayak')
    expect(await lastDigest(w, 'walt')).toEqual(UNTIL(11))
  })

  it('keeps activity that arrives between queueing and sending for the next digest', async () => {
    const w = await world()
    const sent = capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    sent.length = 0
    await digests(w, RUN(10))
    await addIdea(w, 'sam', 'alex', 'Canoe', new Date(RUN(10).getTime() + 1800_000))
    await flush(w, new Date(RUN(10).getTime() + 3600_000))
    const first = sent.filter((m) => m.to === w.f.people.walt.email)
    expect(first).toHaveLength(1)
    expect(first[0].text).toContain('Kayak')
    expect(first[0].text).not.toContain('Canoe')
    expect(await lastDigest(w, 'walt')).toEqual(UNTIL(10))
    await digests(w, RUN(11))
    await flush(w, RUN(11))
    const second = sent.filter((m) => m.to === w.f.people.walt.email)
    expect(second).toHaveLength(2)
    expect(second[1].text).toContain('Canoe')
    expect(second[1].text).not.toContain('Kayak')
  })

  it('drops a queued digest to someone who left, turned it off or lost the event, and keeps last_digest_at', async () => {
    const w = await world()
    const sent = capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    sent.length = 0
    await digests(w, RUN(10))
    expect((await outboxOf(w, 'walt')).length + (await outboxOf(w, 'priya')).length).toBe(2)
    await sql`update event_members set removed_at = now() where event_id = ${w.f.eventId} and person_id = ${w.p('walt')}`
    await sql`update event_members set digest_on = false where event_id = ${w.f.eventId} and person_id = ${w.p('priya')}`
    await flush(w, RUN(10))
    expect(sent.filter((m) => [w.f.people.walt.email, w.f.people.priya.email].includes(m.to))).toEqual([])
    for (const k of ['walt', 'priya'] as const) {
      expect((await outboxOf(w, k))[0].dropped_at, k).not.toBeNull()
      expect(await lastDigest(w, k), k).toBeNull()
    }
    // Everyone is back. Mug is for Priya, so the others have a digest to send; a digest queued for an event that is deleted before it is sent is dropped.
    await sql`update event_members set removed_at = null, digest_on = true where event_id = ${w.f.eventId}`
    await addIdea(w, 'sam', 'priya', 'Mug', at(11))
    await digests(w, RUN(12))
    await sql`update events set deleted_at = now() where id = ${w.f.eventId}`
    sent.length = 0
    await flush(w, RUN(12))
    expect(sent).toEqual([])
  })

  it('stops at its time budget and finishes on the next run', async () => {
    const w = await world()
    capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    const none = await digests(w, RUN(10), { deadline: Date.now() - 1 })
    expect(none).toMatchObject({ queued: 0, done: false })
    expect(await outboxOf(w, 'walt')).toHaveLength(0)
    const rest = await digests(w, RUN(10), { deadline: Date.now() + 60_000 })
    expect(rest.done).toBe(true)
    expect(rest.queued).toBeGreaterThanOrEqual(1)
    expect(await outboxOf(w, 'walt')).toHaveLength(1)
    // Nothing is queued twice by the run that followed.
    const again = await digests(w, RUN(10))
    expect(again.queued).toBe(0)
    expect(await outboxOf(w, 'walt')).toHaveLength(1)
  })

  it('takes the date from the New York calendar, so two runs on one Eastern day make one digest', async () => {
    const w = await world()
    capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    // 03:00 UTC on the 11th is still the evening of the 10th in New York.
    await digests(w, new Date('2026-11-10T22:00:00Z'))
    await digests(w, new Date('2026-11-11T03:00:00Z'))
    const rows = await outboxOf(w, 'walt')
    expect(rows).toHaveLength(1)
    expect(rows[0].dedupe_key).toMatch(/:2026-11-10$/)
  })
})

describe('the window of a daily digest', () => {
  it('ends before 14:00 UTC whenever the run is, so later runs only catch up', async () => {
    const w = await world()
    const sent = capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    // After the 14:00 run's window, so it belongs to the next day's.
    await addIdea(w, 'sam', 'alex', 'Canoe', new Date(Date.UTC(2026, 10, 10, 14, 30)))
    sent.length = 0

    // The 14:00 run was missed. The 15:00 run makes the digest the 14:00 one would have.
    await digests(w, at(10, 15))
    const rows = await outboxOf(w, 'walt')
    expect(rows).toHaveLength(1)
    expect(rows[0].payload.until).toBe(UNTIL(10).toISOString())
    await flush(w, at(10, 15))
    const first = sent.filter((m) => m.to === w.f.people.walt.email)
    expect(first).toHaveLength(1)
    expect(first[0].text).toContain('Kayak')
    expect(first[0].text).not.toContain('Canoe')
    // The runs after it that day have nothing more to make, and activity at 14:30 waits for the next day.
    await digests(w, at(10, 18))
    expect(await outboxOf(w, 'walt')).toHaveLength(1)
    await digests(w, RUN(11))
    await flush(w, RUN(11))
    const walt = sent.filter((m) => m.to === w.f.people.walt.email)
    expect(walt).toHaveLength(2)
    expect(walt[1].text).toContain('Canoe')
    expect(walt[1].text).not.toContain('Kayak')
  })

  it('ends a minute before the run when the run is before 14:00 UTC', async () => {
    const w = await world()
    capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    await digests(w, at(10, 10))
    expect((await outboxOf(w, 'walt'))[0].payload.until).toBe(new Date(at(10, 10).getTime() - 60_000).toISOString())
  })

  it('leaves activity stamped inside the margin for the next digest, and lists it once', async () => {
    const w = await world()
    const sent = capture()
    const inside = new Date(RUN(10).getTime() - 30_000)
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    await addIdea(w, 'sam', 'alex', 'Stamped late', inside)
    sent.length = 0
    await digests(w, RUN(10))
    await flush(w, RUN(10))
    await digests(w, RUN(11))
    await flush(w, RUN(11))
    await digests(w, RUN(12))
    await flush(w, RUN(12))
    const walt = sent.filter((m) => m.to === w.f.people.walt.email)
    expect(walt).toHaveLength(2)
    expect(walt[0].text).toContain('Kayak')
    expect(walt[0].text).not.toContain('Stamped late')
    expect(walt[1].text).toContain('Stamped late')
    expect(walt.filter((m) => m.text.includes('Stamped late'))).toHaveLength(1)
  })

  it('carries on past an item that fails, and leaves it for the next run', async () => {
    const a = await world()
    const b = await world()
    const sent = capture()
    for (const w of [a, b]) await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    sent.length = 0
    const real = Person.get.bind(Person)
    const bad = vi.spyOn(Person, 'get').mockImplementation(async (id, tx) => {
      if (id === a.p('walt')) throw new Error('boom')
      return real(id, tx)
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const run = await runDigests(RUN(10), { eventIds: [a.f.eventId, b.f.eventId] })
      expect(run.done).toBe(true)
      expect(await outboxOf(a, 'walt')).toHaveLength(0)
      expect(await outboxOf(b, 'walt')).toHaveLength(1)
      expect(log).toHaveBeenCalled()
    } finally {
      bad.mockRestore()
      log.mockRestore()
    }
    await runDigests(RUN(10), { eventIds: [a.f.eventId] })
    expect(await outboxOf(a, 'walt')).toHaveLength(1)
  })

  it('makes one digest when two runs overlap', async () => {
    const w = await world()
    capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    const [x, y] = await Promise.all([digests(w, RUN(10)), digests(w, RUN(10))])
    expect(await outboxOf(w, 'walt')).toHaveLength(1)
    const total = (await sql`select count(*)::int as n from email_outbox where kind = 'digest' and payload->>'eventId' = ${w.f.eventId}`)[0].n
    expect((x.queued as number) + (y.queued as number)).toBe(total)
  })
})

describe('what a digest says', () => {
  it('says a photo-only comment added a photo, with no empty quotes', async () => {
    const w = await world()
    capture()
    const kayak = await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    const [c] = await sql`insert into comments (idea_id, author_id, body, created_at) values (${kayak}, ${w.p('sam')}, '', ${at(3)}) returning id`
    await sql`insert into activity_log (event_id, idea_id, actor_id, kind, details, created_at)
              values (${w.f.eventId}, ${kayak}, ${w.p('sam')}, 'comment_added', ${sql.json({ commentId: c.id })}, ${at(3)})`
    const m = await digestMail(w, 'walt', SINCE0, at(9))
    expect(m.text).toContain('Sam suggested it and added a photo')
    expect(m.html).toContain('Sam suggested it and added a photo')
    expect(m.text + m.html).not.toMatch(/“”|""|Sam: /)
  })

  it('leaves out Add an idea once the occasion has passed and nothing has taken its place', async () => {
    const w = await world()
    capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    const open = await digestMail(w, 'walt', SINCE0, at(9))
    expect(open.text).toContain('Add an idea for Alex')
    const over = await digestMail(w, 'walt', SINCE0, at(9), new Date('2026-12-26T15:00:00Z'))
    expect(over.text).toContain('Kayak')
    expect(over.text).not.toContain('Add an idea')
    expect(over.text).not.toContain('Reply:')
    expect(nexts(over.html).filter((n) => n.includes('#add-'))).toEqual([])
  })

  it('spans a rollover: the old occasion is read-only and the new one takes Add an idea', async () => {
    const w = await world()
    capture()
    await sql`update events set recurrence = ${sql.json({ type: 'fixed', month: 12, day: 25 })} where id = ${w.f.eventId}`
    await addIdea(w, 'sam', 'alex', 'Kayak', new Date('2026-12-24T16:00:00Z'))
    const after = new Date('2026-12-26T15:00:00Z')
    await runRollover(after, { eventIds: [w.f.eventId] })
    await backgroundSettled()
    expect((await sql`select count(*)::int as n from occurrences where event_id = ${w.f.eventId}`)[0].n).toBe(2)
    const m = await digestMail(w, 'walt', SINCE0, new Date('2026-12-26T13:59:00Z'), after)
    expect(m.text).toContain('Kayak')
    expect(m.text).not.toContain('Reply:')
    expect(m.text).toContain('Add an idea for Alex')
  })

  it('names the givers that are still there, whoever was merged away since', async () => {
    const w = await world()
    capture()
    const kayak = await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    await act(w, 'sam', 'PUT', `/ideas/${kayak}/decision`, { decision: 'yes', giverIds: [w.p('sam'), w.p('priya')] }, at(3))
    const [pia] = await sql`insert into people (name) values ('Pia') returning id`
    const priya = (await Person.get(w.p('priya')))!
    const target = (await Person.get(pia.id))!
    await withTx((tx) => priya.mergeInto(target, new Date(), tx))
    const m = await digestMail(w, 'walt', SINCE0, at(9))
    expect(m.text).toContain('Sam suggested it and decided yes (Sam giving)')
    expect(m.text).not.toContain('Someone')
  })

  it('never shows an idea for someone who has stopped getting gifts, to anyone', async () => {
    const w = await world()
    capture()
    await sql`update event_members set gets_gifts = true where event_id = ${w.f.eventId} and person_id = ${w.p('walt')}`
    await addIdea(w, 'priya', 'walt', 'Watch', at(3))
    await addIdea(w, 'priya', 'alex', 'Kayak', at(3))
    // While he is a recipient it is for everyone but him.
    expect((await digestMail(w, 'alex', SINCE0, at(9))).text).toContain('Watch')
    expect((await digestMail(w, 'sam', SINCE0, at(9))).text).toContain('Watch')
    expect(await contentFor(w, 'walt', SINCE0, at(9))).not.toBeNull()
    expect((await digestMail(w, 'walt', SINCE0, at(9))).text).not.toContain('Watch')
    await sql`update event_members set gets_gifts = false where event_id = ${w.f.eventId} and person_id = ${w.p('walt')}`
    expect(await contentFor(w, 'alex', SINCE0, at(9))).toBeNull()
    for (const k of ['sam', 'walt'] as const) {
      const text = (await digestMail(w, k, SINCE0, at(9))).text
      expect(text, k).toContain('Kayak')
      expect(text, k).not.toContain('Watch')
    }
  })

  it('gives a person merged into another no digest of their own, and the one they merged into has one', async () => {
    const w = await world()
    capture()
    await addIdea(w, 'sam', 'alex', 'Kayak', at(2))
    const old = (await Person.get(w.p('walt')))!
    const target = (await Person.get(w.p('priya')))!
    await withTx((tx) => old.mergeInto(target, new Date(), tx))
    await digests(w, RUN(10))
    expect(await outboxOf(w, 'priya')).toHaveLength(1)
    expect(await outboxOf(w, 'walt')).toHaveLength(0)
  })
})
