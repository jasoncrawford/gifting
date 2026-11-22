import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { setClockForTest } from '../../server/clock.js'
import { sql } from '../../server/db.js'
import { setMailerForTest, type OutgoingMail } from '../../server/email/mailer.js'
import { flushOutbox, SEND_TIMEOUT_MS } from '../../server/email/outbox.js'
import { render, Withheld, type Recipient } from '../../server/email/templates/index.js'
import { env } from '../../server/env.js'
import { NOT_FOUND_BODY } from '../../server/http.js'
import { Occurrence } from '../../server/models/occurrence.js'
import { runReminders } from '../../server/jobs/reminders.js'
import { runRollover } from '../../server/jobs/rollover.js'
import { BUDGET_MS, cronAuthorized } from '../../server/routes/jobs.js'
import { setSignalerForTest, type SignalMessage } from '../../server/realtime/signal.js'
import { bearer, tokenFor } from './helpers/auth.js'
import { build } from './helpers/fixtures.js'

afterEach(async () => {
  await sql`delete from email_outbox where kind in ('digest', 'reminder')`
  setMailerForTest(null)
  setSignalerForTest()
  setClockForTest()
})

const SECRET = env.CRON_SECRET
const auth = { authorization: `Bearer ${SECRET}` }

async function world(date: string, recurrence: object = { type: 'none' }) {
  const f = await build({
    title: 'Christmas',
    kind: 'christmas',
    date,
    creator: 'alex',
    members: {
      alex: { name: 'Alex', getsGifts: true, participates: true },
      priya: { name: 'Priya', getsGifts: true, participates: true },
      walt: { name: 'Walt', getsGifts: false, participates: true },
      gone: { name: 'Gone', getsGifts: false, participates: true },
      zoe: { name: 'Zoe', getsGifts: true, participates: false, email: false },
    },
    ideas: {},
  })
  await sql`update events set recurrence = ${sql.json(recurrence as never)} where id = ${f.eventId}`
  await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.gone.id}`
  // Made long ago unless a test says otherwise.
  await sql`update occurrences set created_at = '2020-01-01T00:00:00Z' where event_id = ${f.eventId}`
  return f
}
type W = Awaited<ReturnType<typeof world>>

function capture() {
  const sent: OutgoingMail[] = []
  setMailerForTest(async (m) => {
    sent.push(m)
    return { id: randomUUID() }
  })
  setSignalerForTest(async () => {})
  return sent
}
const only = (f: W) => ({ eventIds: [f.eventId] })
const remindersOf = (f: W) =>
  sql`select o.person_id, o.dedupe_key, o.payload, o.sent_at from email_outbox o
      where o.kind = 'reminder' and o.person_id in ${sql(Object.values(f.people).map((p) => p.id))} order by o.dedupe_key`
const remindedAt = async (f: W) => (await sql`select reminded_at from occurrences where id = ${f.occurrenceId}`)[0].reminded_at as Date | null
const occurrencesOf = async (f: W) => (await sql`select id, date::text as date from occurrences where event_id = ${f.eventId} order by date`) as unknown as { id: string; date: string }[]
const recipient = (f: W, k: keyof W['people']): Recipient => ({ id: f.people[k].id, name: f.people[k].name, email: f.people[k].email ?? 'x@example.test' })

describe('reminders', () => {
  it('go to every current participant, once, when the date is 30 days out', async () => {
    const f = await world('2026-12-25')
    const sent = capture()
    const now = new Date('2026-11-25T14:00:00Z')
    const result = await runReminders(now, only(f))
    expect(result.done).toBe(true)
    const rows = await remindersOf(f)
    // Alex, Priya and Walt: not Zoe (no access), not Gone (left).
    expect(rows.map((r) => r.person_id).sort()).toEqual([f.people.alex.id, f.people.priya.id, f.people.walt.id].sort())
    expect(rows.every((r) => r.dedupe_key.startsWith(`reminder:${f.occurrenceId}:`))).toBe(true)
    expect(rows[0].payload).toEqual({ occurrenceId: f.occurrenceId })
    expect(await remindedAt(f)).toEqual(now)
    // Once: a second run, and one that evening, queue nothing.
    await runReminders(now, only(f))
    await runReminders(new Date('2026-11-26T15:00:00Z'), only(f))
    expect(await remindersOf(f)).toHaveLength(3)
    await flushOutbox(3, now, { ids: (await sql`select id from email_outbox where kind = 'reminder' and person_id in ${sql(rows.map((r) => r.person_id))}`).map((r) => r.id) })
    expect(sent.map((m) => m.to).sort()).toEqual([f.people.alex.email, f.people.priya.email, f.people.walt.email].sort())
    expect(sent[0].subject).toContain('Christmas')
  })

  it('wait until the date is 30 days away, and catch up on a later run', async () => {
    const f = await world('2026-12-25')
    capture()
    await runReminders(new Date('2026-11-24T14:00:00Z'), only(f))
    expect(await remindersOf(f)).toHaveLength(0)
    expect(await remindedAt(f)).toBeNull()
    // The runs on the 25th, 26th and 27th were all missed.
    await runReminders(new Date('2026-12-02T14:00:00Z'), only(f))
    expect(await remindersOf(f)).toHaveLength(3)
  })

  it('follow New York’s calendar for what day it is', async () => {
    const f = await world('2026-12-25')
    capture()
    // 04:59 UTC on 26 November is still the 25th in New York: 30 days out. 04:59 UTC on the 25th is the 24th.
    await runReminders(new Date('2026-11-25T04:59:00Z'), only(f))
    expect(await remindersOf(f)).toHaveLength(0)
    await runReminders(new Date('2026-11-26T04:59:00Z'), only(f))
    expect(await remindersOf(f)).toHaveLength(3)
  })

  it('skip an occurrence created less than 30 days before the date', async () => {
    const early = await world('2026-12-25')
    const exact = await world('2026-12-25')
    const late = await world('2026-12-25')
    const lateEnough = await world('2026-12-25')
    capture()
    // Created on 25 November (30 days before) is early enough; on the 26th is not; the evening of the 25th, New York time, is still the 25th.
    await sql`update occurrences set created_at = '2026-10-01T00:00:00Z' where id = ${early.occurrenceId}`
    await sql`update occurrences set created_at = '2026-11-25T15:00:00Z' where id = ${exact.occurrenceId}`
    await sql`update occurrences set created_at = '2026-11-26T15:00:00Z' where id = ${late.occurrenceId}`
    await sql`update occurrences set created_at = '2026-11-26T04:00:00Z' where id = ${lateEnough.occurrenceId}`
    const now = new Date('2026-12-10T14:00:00Z')
    for (const f of [early, exact, late, lateEnough]) await runReminders(now, only(f))
    expect(await remindersOf(early)).toHaveLength(3)
    expect(await remindersOf(exact)).toHaveLength(3)
    expect(await remindersOf(lateEnough)).toHaveLength(3)
    expect(await remindersOf(late)).toHaveLength(0)
    // Skipped for good: reminded_at stays null and nothing comes on a later run, though the date is still ahead.
    await runReminders(new Date('2026-12-20T14:00:00Z'), only(late))
    expect(await remindersOf(late)).toHaveLength(0)
  })

  it('count 30 days across a leap February', async () => {
    const leap = await world('2028-03-01')
    const plain = await world('2027-03-01')
    capture()
    await runReminders(new Date('2028-01-30T15:00:00Z'), only(leap))
    expect(await remindersOf(leap)).toHaveLength(0)
    await runReminders(new Date('2028-01-31T15:00:00Z'), only(leap))
    expect(await remindersOf(leap)).toHaveLength(3)
    await runReminders(new Date('2027-01-29T15:00:00Z'), only(plain))
    expect(await remindersOf(plain)).toHaveLength(0)
    await runReminders(new Date('2027-01-30T15:00:00Z'), only(plain))
    expect(await remindersOf(plain)).toHaveLength(3)
  })

  it('are not sent for past dates, deleted events, or an occurrence already reminded', async () => {
    const past = await world('2026-11-01')
    const deleted = await world('2026-12-25')
    const done = await world('2026-12-25')
    capture()
    await sql`update events set deleted_at = now() where id = ${deleted.eventId}`
    await sql`update occurrences set reminded_at = '2026-11-25T14:00:00Z' where id = ${done.occurrenceId}`
    const now = new Date('2026-11-25T14:00:00Z')
    for (const f of [past, deleted, done]) await runReminders(now, only(f))
    for (const f of [past, deleted, done]) expect(await remindersOf(f)).toHaveLength(0)
    // On the day itself the occurrence is still open.
    const today = await world('2026-11-25')
    await runReminders(now, only(today))
    expect(await remindersOf(today)).toHaveLength(3)
  })

  it('are not queued for people with all email off, a bouncing address or no email', async () => {
    const f = await world('2026-12-25')
    capture()
    await sql`update people set all_email_off = true where id = ${f.people.priya.id}`
    await sql`update people set email_status = 'bounced' where id = ${f.people.walt.id}`
    await runReminders(new Date('2026-11-25T14:00:00Z'), only(f))
    expect((await remindersOf(f)).map((r) => r.person_id)).toEqual([f.people.alex.id])
  })

  it('stop at their time budget, and the next run finishes', async () => {
    const f = await world('2026-12-25')
    capture()
    const now = new Date('2026-11-25T14:00:00Z')
    const cut = await runReminders(now, { ...only(f), deadline: Date.now() - 1 })
    expect(cut).toMatchObject({ queued: 0, done: false })
    expect(await remindersOf(f)).toHaveLength(0)
    expect((await runReminders(now, only(f))).done).toBe(true)
    expect(await remindersOf(f)).toHaveLength(3)
  })

  it('carry on past an occurrence that fails, and leave it for the next run', async () => {
    const a = await world('2026-12-25')
    const b = await world('2026-12-25')
    capture()
    const real = Occurrence.prototype.markReminded
    const bad = vi.spyOn(Occurrence.prototype, 'markReminded').mockImplementation(async function (this: Occurrence, ...args) {
      if (this.id === a.occurrenceId) throw new Error('boom')
      return real.apply(this, args)
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const run = await runReminders(new Date('2026-11-25T14:00:00Z'), { eventIds: [a.eventId, b.eventId] })
      expect(run.done).toBe(true)
      expect(await remindersOf(a)).toHaveLength(0)
      expect(await remindersOf(b)).toHaveLength(3)
      expect(log).toHaveBeenCalled()
    } finally {
      bad.mockRestore()
      log.mockRestore()
    }
    await runReminders(new Date('2026-11-25T15:00:00Z'), only(a))
    expect(await remindersOf(a)).toHaveLength(3)
  })

  it('queue once for each person when two runs overlap', async () => {
    const f = await world('2026-12-25')
    capture()
    const now = new Date('2026-11-25T14:00:00Z')
    const [x, y] = await Promise.all([runReminders(now, only(f)), runReminders(now, only(f))])
    expect(await remindersOf(f)).toHaveLength(3)
    expect((x.queued as number) + (y.queued as number)).toBe(3)
  })

  it('say the same thing to everyone but for their own toggles, and carry no counts', async () => {
    const f = await world('2026-12-25')
    capture()
    // Ideas and comments are all around, so a count would have something to count.
    const [idea] = await sql`
      insert into ideas (occurrence_id, recipient_id, suggested_by, title, email_subject, group_position)
      values (${f.occurrenceId}, ${f.people.priya.id}, ${f.people.walt.id}, 'REMINDER-HIDDEN-TITLE', 'Gift idea', 1) returning id`
    await sql`insert into comments (idea_id, author_id, body) values (${idea.id}, ${f.people.walt.id}, 'REMINDER-HIDDEN-COMMENT')`
    const now = new Date('2026-11-25T14:00:00Z')
    const payload = { occurrenceId: f.occurrenceId }
    const alex = await render('reminder', payload, recipient(f, 'alex'), now)
    const priya = await render('reminder', payload, recipient(f, 'priya'), now)
    const walt = await render('reminder', payload, recipient(f, 'walt'), now)
    const norm = (s: string) => s.replace(/\/l\/[A-Za-z0-9_-]+/g, '/l/<t>').replace(/unsubscribe\?t=[A-Za-z0-9_.-]+/g, 'unsubscribe?t=<t>').replace(/[0-9a-f-]{36}/g, '<id>')
    // Two recipients: byte for byte the same, hidden content or not.
    expect(norm(priya.text)).toBe(norm(alex.text))
    expect(norm(priya.html)).toBe(norm(alex.html))
    expect(priya.subject).toBe(alex.subject)
    // A participant who gets no gifts differs only in the lines that explain the wish list.
    expect(norm(walt.text)).not.toBe(norm(alex.text))
    const lines = (s: string) => norm(s).split('\n')
    const extra = lines(alex.text).filter((l) => !lines(walt.text).includes(l))
    expect(extra.length).toBeGreaterThan(0)
    expect(extra.length).toBeLessThanOrEqual(2)
    expect(lines(walt.text).filter((l) => !lines(alex.text).includes(l))).toEqual([])
    for (const m of [alex, priya, walt]) {
      expect(m.subject).toBe('Christmas is in 30 days')
      expect(m.text).toContain('Friday, December 25')
      expect(m.text + m.html).not.toMatch(/REMINDER-HIDDEN|\b\d+ (new )?(ideas?|comments?|decisions?)\b/i)
      expect(m.headers!['List-Unsubscribe']).toMatch(/\/api\/unsubscribe\?t=/)
      expect(m.headers!['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
      expect(m.text).toContain('/l/')
    }
    // Late catch-up days change only the number of days.
    const later = await render('reminder', payload, recipient(f, 'alex'), new Date('2026-12-24T14:00:00Z'))
    expect(later.subject).toBe('Christmas is tomorrow')
    expect((await render('reminder', payload, recipient(f, 'alex'), new Date('2026-12-25T14:00:00Z'))).subject).toBe('Christmas is today')
  })

  it('tell the only person who gets gifts nothing about suggesting for others', async () => {
    const f = await world('2026-12-25')
    const now = new Date('2026-11-25T14:00:00Z')
    const payload = { occurrenceId: f.occurrenceId }
    // Priya is the only one who gets gifts: Zoe has left, and the rest are only giving.
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.zoe.id}`
    await sql`update event_members set gets_gifts = false where event_id = ${f.eventId} and person_id <> ${f.people.priya.id} and participates`
    const priya = await render('reminder', payload, recipient(f, 'priya'), now)
    const walt = await render('reminder', payload, recipient(f, 'walt'), now)
    expect(priya.text).not.toMatch(/for the others|too\./)
    expect(priya.text).toContain('wish list')
    expect(priya.text).toContain('stays hidden from you')
    // Anyone else can still suggest ideas for her.
    expect(walt.text).toContain('suggest ideas for the others')
    expect(walt.text).not.toContain('wish list')
    // With others on the list, the line is the shared one.
    await sql`update event_members set gets_gifts = true where event_id = ${f.eventId} and person_id = ${f.people.alex.id}`
    const again = await render('reminder', payload, recipient(f, 'priya'), now)
    expect(again.text).toContain('suggest ideas for the others')
    expect(again.text).toContain("You're on the gift list too")
  })

  it('are refused to someone who is not a participant, for a deleted event, or once the date has passed', async () => {
    const f = await world('2026-12-25')
    const now = new Date('2026-11-25T14:00:00Z')
    const payload = { occurrenceId: f.occurrenceId }
    await expect(render('reminder', payload, recipient(f, 'zoe'), now)).rejects.toBeInstanceOf(Withheld)
    await expect(render('reminder', payload, recipient(f, 'gone'), now)).rejects.toBeInstanceOf(Withheld)
    await expect(render('reminder', payload, recipient(f, 'alex'), new Date('2026-12-26T15:00:00Z'))).rejects.toBeInstanceOf(Withheld)
    await expect(render('reminder', { occurrenceId: 'nope' }, recipient(f, 'alex'), now)).rejects.toBeInstanceOf(Withheld)
    await sql`update events set deleted_at = now() where id = ${f.eventId}`
    await expect(render('reminder', payload, recipient(f, 'alex'), now)).rejects.toBeInstanceOf(Withheld)
  })

  it('are dropped at send time for someone who has left by then', async () => {
    const f = await world('2026-12-25')
    const sent = capture()
    const now = new Date('2026-11-25T14:00:00Z')
    await runReminders(now, only(f))
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.walt.id}`
    await sql`update events set deleted_at = now() where id = ${f.eventId}`
    const ids = (await sql`select id from email_outbox where kind = 'reminder' and person_id in ${sql(Object.values(f.people).map((p) => p.id))}`).map((r) => r.id)
    await flushOutbox(10, now, { ids })
    expect(sent).toEqual([])
  })
})

describe('rollover', () => {
  const fixed = { type: 'fixed', month: 12, day: 25 }

  it('carries on past an event that fails, and leaves it for the next run', async () => {
    const fixed12 = { type: 'fixed', month: 12, day: 25 }
    const a = await world('2026-12-25', fixed12)
    const b = await world('2026-12-25', fixed12)
    capture()
    const real = Occurrence.createNext.bind(Occurrence)
    const bad = vi.spyOn(Occurrence, 'createNext').mockImplementation(async (eventId, ...rest) => {
      if (eventId === a.eventId) throw new Error('boom')
      return real(eventId, ...rest)
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const after = new Date('2026-12-26T15:00:00Z')
    try {
      const run = await runRollover(after, { eventIds: [a.eventId, b.eventId] })
      expect(run.done).toBe(true)
      expect(await occurrencesOf(a)).toHaveLength(1)
      expect(await occurrencesOf(b)).toHaveLength(2)
      expect(log).toHaveBeenCalled()
    } finally {
      bad.mockRestore()
      log.mockRestore()
    }
    await runRollover(after, only(a))
    expect(await occurrencesOf(a)).toHaveLength(2)
  })

  it('makes the next occurrence the day after the date, with the same people and nothing in it', async () => {
    const f = await world('2026-12-25', fixed)
    const signals: SignalMessage[] = []
    capture()
    setSignalerForTest(async (m) => void signals.push(...m))
    await tokenFor(f.people.alex)
    const [idea] = await sql`
      insert into ideas (occurrence_id, recipient_id, suggested_by, title, email_subject, group_position)
      values (${f.occurrenceId}, ${f.people.priya.id}, ${f.people.walt.id}, 'Last year', 'Gift idea', 1) returning id`
    const membersBefore = await sql`select person_id, gets_gifts, participates, removed_at from event_members where event_id = ${f.eventId} order by person_id`

    // The day of the date, and the evening after it in New York: still open.
    await runRollover(new Date('2026-12-25T15:00:00Z'), only(f))
    await runRollover(new Date('2026-12-26T04:59:00Z'), only(f))
    expect(await occurrencesOf(f)).toHaveLength(1)

    const result = await runRollover(new Date('2026-12-26T05:00:00Z'), only(f))
    expect(result).toMatchObject({ created: 1, done: true })
    const after = await occurrencesOf(f)
    expect(after.map((o) => o.date)).toEqual(['2026-12-25', '2027-12-25'])
    const next = after[1]
    expect(await sql`select 1 from ideas where occurrence_id = ${next.id}`).toHaveLength(0)
    expect((await sql`select occurrence_id from ideas where id = ${idea.id}`)[0].occurrence_id).toBe(f.occurrenceId)
    expect(await sql`select person_id, gets_gifts, participates, removed_at from event_members where event_id = ${f.eventId} order by person_id`).toEqual(membersBefore)
    expect((await sql`select recurrence from events where id = ${f.eventId}`)[0].recurrence).toEqual(fixed)
    expect((await sql`select reminded_at from occurrences where id = ${next.id}`)[0].reminded_at).toBeNull()
    expect((await sql`select created_at from occurrences where id = ${next.id}`)[0].created_at).toEqual(new Date('2026-12-26T05:00:00Z'))
    // Participants are told the event changed, with nothing in the signal but the event.
    const topics = signals.map((s) => s.topic)
    const authIds = (await sql`select auth_user_id from people where id in ${sql([f.people.alex.id])}`).map((r) => `user:${r.auth_user_id}`)
    for (const t of authIds) expect(topics).toContain(t)
    for (const s of signals) expect(s.payload).toEqual({ eventId: f.eventId })

    // Again, later: nothing more.
    await runRollover(new Date('2026-12-26T05:00:00Z'), only(f))
    await runRollover(new Date('2027-03-01T15:00:00Z'), only(f))
    expect(await occurrencesOf(f)).toHaveLength(2)
  })

  it('is safe to run twice at once', async () => {
    const f = await world('2026-12-25', fixed)
    capture()
    const now = new Date('2026-12-26T15:00:00Z')
    await Promise.all([runRollover(now, only(f)), runRollover(now, only(f)), runRollover(now, only(f))])
    await backgroundSettled()
    expect(await occurrencesOf(f)).toHaveLength(2)
  })

  it('moves Feb 29 to Feb 28 in other years, and back in the next leap year', async () => {
    const f = await world('2028-02-29', { type: 'fixed', month: 2, day: 29 })
    capture()
    await runRollover(new Date('2028-03-01T15:00:00Z'), only(f))
    expect((await occurrencesOf(f)).map((o) => o.date)).toEqual(['2028-02-29', '2029-02-28'])
    await runRollover(new Date('2029-03-01T15:00:00Z'), only(f))
    await runRollover(new Date('2030-03-01T15:00:00Z'), only(f))
    await runRollover(new Date('2031-03-01T15:00:00Z'), only(f))
    expect((await occurrencesOf(f)).map((o) => o.date)).toEqual(['2028-02-29', '2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29'])
  })

  it('follows an nth-weekday rule: the fourth Thursday of November and the last Monday of May', async () => {
    const thanks = await world('2026-11-26', { type: 'nth_weekday', month: 11, weekday: 4, n: 4 })
    const memorial = await world('2026-05-25', { type: 'nth_weekday', month: 5, weekday: 1, n: 5 })
    capture()
    await runRollover(new Date('2026-11-27T15:00:00Z'), only(thanks))
    await runRollover(new Date('2026-05-26T15:00:00Z'), only(memorial))
    expect((await occurrencesOf(thanks)).map((o) => o.date)).toEqual(['2026-11-26', '2027-11-25'])
    expect((await occurrencesOf(memorial)).map((o) => o.date)).toEqual(['2026-05-25', '2027-05-31'])
    await runRollover(new Date('2027-11-26T15:00:00Z'), only(thanks))
    expect((await occurrencesOf(thanks)).map((o) => o.date)).toEqual(['2026-11-26', '2027-11-25', '2028-11-23'])
  })

  it('catches up after missed days to the next date that is still to come', async () => {
    const f = await world('2026-12-25', fixed)
    capture()
    await runRollover(new Date('2029-06-01T15:00:00Z'), only(f))
    expect((await occurrencesOf(f)).map((o) => o.date)).toEqual(['2026-12-25', '2029-12-25'])
    // The next date being today is allowed: it is still open.
    const g = await world('2026-12-25', fixed)
    await runRollover(new Date('2029-12-25T15:00:00Z'), only(g))
    expect((await occurrencesOf(g)).map((o) => o.date)).toEqual(['2026-12-25', '2029-12-25'])
  })

  it('makes nothing for a one-time event, once recurrence has stopped, a deleted event, or one with a future occurrence', async () => {
    const once = await world('2026-12-25')
    const stopped = await world('2026-12-25', fixed)
    const deleted = await world('2026-12-25', fixed)
    const ahead = await world('2026-12-25', fixed)
    capture()
    await sql`update events set recurrence = '{"type":"none"}'::jsonb where id = ${stopped.eventId}`
    await sql`update events set deleted_at = now() where id = ${deleted.eventId}`
    await sql`insert into occurrences (event_id, date) values (${ahead.eventId}, '2027-06-01')`
    const now = new Date('2026-12-27T15:00:00Z')
    for (const f of [once, stopped, deleted]) await runRollover(now, only(f))
    await runRollover(now, only(ahead))
    for (const f of [once, stopped, deleted]) expect(await occurrencesOf(f)).toHaveLength(1)
    expect(await occurrencesOf(ahead)).toHaveLength(2)
  })

  it('leaves the old occurrence in past events and its hidden ideas hidden from their recipient', async () => {
    const f = await world('2026-12-25', fixed)
    capture()
    const alex = await tokenFor(f.people.alex)
    const priya = await tokenFor(f.people.priya)
    const [hidden] = await sql`
      insert into ideas (occurrence_id, recipient_id, suggested_by, title, email_subject, group_position)
      values (${f.occurrenceId}, ${f.people.priya.id}, ${f.people.alex.id}, 'Hidden last year', 'Gift idea', 1) returning id`
    const get = async (token: string, path: string) => {
      const res = await app.request(`/api${path}`, { headers: bearer(token) })
      return { status: res.status, text: await res.text() }
    }
    await runRollover(new Date('2026-12-26T15:00:00Z'), only(f))
    const [, next] = await occurrencesOf(f)
    setClockForTest(() => new Date('2026-12-27T15:00:00Z'))
    const past = JSON.parse((await get(alex, '/events?scope=past')).text)
    expect(past.events.map((e: { occurrenceId: string }) => e.occurrenceId)).toEqual([f.occurrenceId])
    const upcoming = JSON.parse((await get(alex, '/events?scope=upcoming')).text)
    expect(upcoming.events.map((e: { occurrenceId: string }) => e.occurrenceId)).toEqual([next.id])
    const view = JSON.parse((await get(alex, `/occurrences/${next.id}/view`)).text)
    expect(view.recipients.every((r: { ideas: unknown[] }) => r.ideas.length === 0)).toBe(true)
    // Priya still can't see what was suggested for her, in the past or anywhere.
    const hiddenAnswer = await get(priya, `/ideas/${hidden.id}`)
    expect(hiddenAnswer).toEqual(await get(priya, `/ideas/${randomUUID()}`))
    expect(hiddenAnswer.status).toBe(404)
    expect(hiddenAnswer.text).toBe(JSON.stringify(NOT_FOUND_BODY))
    // Writes to the finished occurrence are refused.
    const write = await app.request(`/api/occurrences/${f.occurrenceId}/ideas`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(alex) },
      body: JSON.stringify({ recipientId: f.people.priya.id, title: 'Too late' }),
    })
    expect(write.status).toBe(409)
    const open = await app.request(`/api/occurrences/${next.id}/ideas`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(alex) },
      body: JSON.stringify({ recipientId: f.people.priya.id, title: 'On time' }),
    })
    expect(open.status).toBe(201)
    await backgroundSettled()
  })
})

describe('the job endpoints', () => {
  const run = (method: string, name: string, headers: Record<string, string> = auth) => app.request(`/api/jobs/${name}`, { method, headers })

  it('accept GET and POST with the secret, and nothing else', async () => {
    capture()
    // Long before anything in the test database, so the daily jobs have nothing to do.
    setClockForTest(() => new Date('2000-01-01T15:00:00Z'))
    for (const method of ['GET', 'POST']) {
      for (const name of ['outbox', 'digests', 'reminders', 'rollover']) {
        const res = await run(method, name)
        expect(res.status, `${method} ${name}`).toBe(200)
        expect(await res.json()).toMatchObject({ ok: true })
      }
    }
    const unauthorized: Record<string, string>[] = [
      {},
      { authorization: '' },
      { authorization: 'Bearer ' },
      { authorization: `Bearer ${SECRET}x` },
      { authorization: `Bearer ${SECRET.slice(0, -1)}` },
      { authorization: `Bearer wrong-secret-of-the-same-len`.slice(0, SECRET.length).padEnd(SECRET.length, 'x') },
      { authorization: SECRET },
      { authorization: `Basic ${SECRET}` },
      { authorization: `Bearer  ${SECRET}` },
      { 'x-cron-secret': SECRET },
    ]
    for (const headers of unauthorized) {
      for (const method of ['GET', 'POST']) {
        const res = await run(method, 'digests', headers)
        expect(res.status, `${method} ${JSON.stringify(headers)}`).toBe(401)
        expect(await res.json()).toEqual({ error: 'Sign in to continue.' })
      }
    }
    // A person's own session is no use here.
    const token = await tokenFor((await build({ title: 'T', kind: 'christmas', date: '2030-12-25', creator: 'a', members: { a: { name: 'A', getsGifts: true, participates: true } }, ideas: {} })).people.a)
    expect((await run('GET', 'digests', bearer(token))).status).toBe(401)
    expect((await app.request('/api/jobs/digests?secret=' + SECRET)).status).toBe(401)
  })

  it('answer an unknown job with the standard 404, but only after the secret', async () => {
    const found = await run('GET', 'nonsense')
    expect(found.status).toBe(404)
    expect(await found.json()).toEqual(NOT_FOUND_BODY)
    expect((await run('POST', 'nonsense')).status).toBe(404)
    expect((await run('GET', 'nonsense', {})).status).toBe(401)
    expect((await run('GET', 'toString')).status).toBe(404)
    expect((await run('GET', '__proto__')).status).toBe(404)
  })

  it('refuse everything when the secret is empty', () => {
    expect(cronAuthorized('Bearer ', '')).toBe(false)
    expect(cronAuthorized('Bearer', '')).toBe(false)
    expect(cronAuthorized('', '')).toBe(false)
    expect(cronAuthorized(undefined, '')).toBe(false)
    expect(cronAuthorized(`Bearer ${SECRET}`, SECRET)).toBe(true)
    expect(cronAuthorized(`Bearer ${SECRET}`, `${SECRET}!`)).toBe(false)
  })

  it('run each job with the app’s clock, and take no time from the request', async () => {
    const f = await world('2026-12-25', { type: 'fixed', month: 12, day: 25 })
    capture()
    setClockForTest(() => new Date('2026-11-25T14:00:00Z'))
    // A time in the request does nothing.
    for (const url of ['/api/jobs/reminders?now=2031-01-01T00:00:00Z', '/api/jobs/rollover?now=2031-01-01T00:00:00Z']) {
      const res = await app.request(url, { method: 'GET', headers: { ...auth, 'x-now': '2031-01-01T00:00:00Z' } })
      expect(res.status).toBe(200)
    }
    const mine = await sql`select dedupe_key from email_outbox where kind = 'reminder' and person_id = ${f.people.alex.id}`
    expect(mine).toHaveLength(1)
    expect(await occurrencesOf(f)).toHaveLength(1)
    // The outbox job sends it. Everything else the unscoped run queued for the test database's other events is set aside.
    await sql`
      update email_outbox set dropped_at = now() where sent_at is null and dropped_at is null
        and person_id <> ${f.people.alex.id}`
    const sent = capture()
    const res = await run('POST', 'outbox')
    expect((await res.json()).sent).toBeGreaterThanOrEqual(1)
    expect(sent.map((m) => m.to)).toContain(f.people.alex.email)
    setClockForTest(() => new Date('2026-12-26T15:00:00Z'))
    await run('GET', 'rollover')
    await backgroundSettled()
    expect((await occurrencesOf(f)).map((o) => o.date)).toEqual(['2026-12-25', '2027-12-25'])
  })

  it('are scheduled in vercel.json: the outbox every 5 minutes, the daily jobs hourly from 14:00 to 18:00 UTC', () => {
    const config = JSON.parse(readFileSync('vercel.json', 'utf8'))
    const crons = Object.fromEntries(config.crons.map((c: { path: string; schedule: string }) => [c.path, c.schedule]))
    expect(crons).toEqual({
      '/api/jobs/outbox': '*/5 * * * *',
      '/api/jobs/digests': '0 14-18 * * *',
      '/api/jobs/reminders': '0 14-18 * * *',
      '/api/jobs/rollover': '0 14-18 * * *',
    })
    expect(config.functions['api/index.ts'].maxDuration).toBeGreaterThanOrEqual(30)
  })

  it('stop starting work early enough that a send begun at the last moment ends inside the time limit', () => {
    const config = JSON.parse(readFileSync('vercel.json', 'utf8'))
    expect(BUDGET_MS + SEND_TIMEOUT_MS).toBeLessThan(config.functions['api/index.ts'].maxDuration * 1000)
  })
})
