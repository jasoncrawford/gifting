import { randomUUID } from 'node:crypto'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { sql } from '../../server/db.js'
import { setMailerForTest, type OutgoingMail } from '../../server/email/mailer.js'
import { flushOutbox } from '../../server/email/outbox.js'
import { runDigests } from '../../server/jobs/digests.js'
import { EMAIL_KINDS, render, Withheld, type EmailKind, type RenderedEmail } from '../../server/email/templates/index.js'
import { service } from '../../server/supabase.js'
import { Member } from '../../server/models/member.js'
import { ideaAccess, canSeeComment } from '../../server/policy/visibility.js'
import { bearer, tokenFor } from './helpers/auth.js'
import { build, CHRISTMAS, type Fixture } from './helpers/fixtures.js'

// The secrecy rule for email. Markers are planted in content that is hidden from some people, then
// every kind of email is generated for every person and the marker must never appear where it is
// hidden: subject, body, From, Reply-To, any header, or any link (including what a link's token
// says). A new email kind has to be added to HOW below, or this file fails.

afterEach(() => setMailerForTest(null))
const NOW = new Date('2026-11-04T15:00:00Z')

type World = Fixture<'alex' | 'priya' | 'sam' | 'ruth' | 'walt' | 'dan' | 'gwen' | 'zoe', 'hidden' | 'own' | 'forZoe' | 'forRuth'>
type Key = keyof World['people']

const MARK = {
  hiddenTitle: 'LEAK-TITLE-HIDDEN',
  hiddenAlex: 'LEAK-COMMENT-ALEX-HIDDEN',
  hiddenSam: 'LEAK-COMMENT-SAM-HIDDEN',
  ownTitle: 'LEAK-TITLE-OWN',
  ownNote: 'LEAK-NOTE-PRIYA',
  ownAlex: 'LEAK-COMMENT-OWN-ALEX',
  zoeTitle: 'LEAK-TITLE-ZOE',
  zoeComment: 'LEAK-COMMENT-ZOE',
  ruthTitle: 'LEAK-TITLE-RUTH',
  ruthComment: 'LEAK-COMMENT-RUTH',
}
// Who decided and who is giving is hidden from a recipient too. These two appear in no mail at all,
// so they are only ever checked as hidden, never as seen.
const DECIDER = 'LEAK-DECIDER-DAN'
const GIVER = 'LEAK-GIVER-GWEN'

let world: World
let tokens: Record<string, string>

// A photo on a comment hidden from Priya, so its signed link is in mail that must be scanned.
async function addPhoto(idea: World['ideas'][keyof World['ideas']], authorId: string, commentId: string): Promise<void> {
  const path = `${idea.id}/${authorId}/${randomUUID()}.png`
  const up = await service.storage.from('comment-images').upload(path, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { contentType: 'image/png' })
  expect(up.error).toBeNull()
  await sql`insert into comment_images (comment_id, storage_path, content_type) values (${commentId}, ${path}, 'image/png')`
}

// The activity a digest reads. The fixtures write rows directly, so the log is filled here: every idea
// and comment, a rename, the decisions, a change of mind, and the deletion of ideas whose titles are markers.
const WHEN = new Date('2026-11-03T12:00:00Z')
async function plantActivity(w: World): Promise<void> {
  const log = (actorId: string, kind: string, ideaId: string | null, details: object) =>
    sql`insert into activity_log (event_id, idea_id, actor_id, kind, details, created_at)
        values (${w.eventId}, ${ideaId}, ${actorId}, ${kind}, ${sql.json(details as never)}, ${WHEN})`
  for (const idea of Object.values(w.ideas)) {
    await log(idea.suggestedBy, 'idea_added', idea.id, { title: idea.title })
    await log(w.people.alex.id, 'renamed', idea.id, { title: `${idea.title} renamed` })
    for (const commentId of idea.commentIds) {
      const [c] = await sql`select author_id from comments where id = ${commentId}`
      await log(c.author_id, 'comment_added', idea.id, { commentId })
    }
  }
  for (const idea of [w.ideas.hidden, w.ideas.own]) {
    await log(w.people.dan.id, 'decided', idea.id, { decision: 'yes', giverIds: [w.people.sam.id, w.people.gwen.id] })
  }
  await log(w.people.priya.id, 'withdrawn', w.ideas.own.id, {})
  await log(w.people.priya.id, 'restored', w.ideas.own.id, {})
  // Deleted ideas leave only this, with the title, and a digest must never print it.
  for (const idea of [w.ideas.hidden, w.ideas.own]) {
    await log(idea.suggestedBy, 'deleted', null, { title: `${idea.title} DELETED`, recipientId: idea.recipientId, suggestedBy: idea.suggestedBy })
  }
}
const SINCE = '2026-11-01T00:00:00Z'

async function make(): Promise<World> {
  const w = await buildWorld()
  await plantActivity(w)
  await addPhoto(w.ideas.hidden, w.people.alex.id, w.ideas.hidden.commentIds[0])
  await addPhoto(w.ideas.own, w.people.alex.id, w.ideas.own.commentIds[1])
  return w
}

async function buildWorld(): Promise<World> {
  return build({
    title: 'Leak Christmas',
    kind: 'christmas',
    date: CHRISTMAS,
    creator: 'alex',
    members: {
      alex: { name: 'Alex', getsGifts: true, participates: true },
      priya: { name: 'Priya', getsGifts: true, participates: true },
      sam: { name: 'Sam', getsGifts: true, participates: true },
      ruth: { name: 'Ruth', getsGifts: true, participates: true },
      walt: { name: 'Walt', getsGifts: false, participates: true },
      dan: { name: DECIDER, getsGifts: false, participates: true },
      gwen: { name: GIVER, getsGifts: false, participates: true },
      zoe: { name: 'Zoe', getsGifts: true, participates: false, email: false },
    },
    ideas: {
      hidden: {
        recipient: 'priya', by: 'alex', title: MARK.hiddenTitle, decision: 'yes', decidedBy: 'dan', givers: ['sam', 'walt', 'gwen'],
        comments: [{ by: 'alex', body: MARK.hiddenAlex }, { by: 'sam', body: MARK.hiddenSam }],
        subscribers: ['alex', 'sam', 'walt'],
      },
      own: {
        recipient: 'priya', by: 'priya', title: MARK.ownTitle, decision: 'yes', decidedBy: 'dan', givers: ['sam', 'gwen'],
        comments: [{ by: 'priya', body: MARK.ownNote }, { by: 'alex', body: MARK.ownAlex }],
        subscribers: ['alex', 'sam'],
      },
      forZoe: {
        recipient: 'zoe', by: 'priya', title: MARK.zoeTitle, comments: [{ by: 'ruth', body: MARK.zoeComment }], subscribers: ['ruth', 'priya'],
      },
      forRuth: {
        recipient: 'ruth', by: 'sam', title: MARK.ruthTitle, comments: [{ by: 'sam', body: MARK.ruthComment }], subscribers: ['sam', 'priya'],
      },
    },
  }) as Promise<World>
}

// What `viewer` may not see, derived from the real policy and not written out by hand.
async function hiddenFrom(w: World, viewer: Key): Promise<string[]> {
  const v = w.people[viewer]
  const hidden: string[] = []
  const member = await Member.get(w.eventId, v.id)
  const participant = !!member?.isParticipant
  const rows = await sql`
    select i.id, i.title, i.recipient_id, i.suggested_by from ideas i where i.occurrence_id = ${w.occurrenceId}`
  for (const idea of rows) {
    const facts = await Member.ideaFacts(w.eventId, { recipientId: idea.recipient_id, suggestedBy: idea.suggested_by })
    const sees = participant && ideaAccess(v.id, facts) !== 'none'
    if (!sees) hidden.push(idea.title, idea.id)
    // A recipient never learns who is giving or who decided, on their own idea or any other.
    if (!sees || ideaAccess(v.id, facts) === 'own') hidden.push(...(await hiddenPeople(idea.id)))
    for (const c of await sql`select id, body, author_id from comments where idea_id = ${idea.id}`) {
      if (!participant || !canSeeComment(v.id, facts, c.author_id)) hidden.push(c.body)
    }
  }
  return hidden
}

async function hiddenPeople(ideaId: string): Promise<string[]> {
  const rows = await sql`
    select p.name from people p
    where p.id in (select person_id from idea_givers where idea_id = ${ideaId}
                   union select decided_by from ideas where id = ${ideaId} and decided_by is not null)
      and p.name in (${DECIDER}, ${GIVER})`
  return rows.map((r) => r.name)
}

// Everything a mail app or a forwarded copy could show, plus the readable form of what links carry.
function haystack(m: RenderedEmail): string {
  const fields = [m.subject, m.html, m.text, m.from, m.replyTo ?? '', ...Object.entries(m.headers ?? {}).flat()]
  const found = [...fields]
  for (const url of fields.join('\n').match(/https?:\/\/[^\s"'<>]+/g) ?? []) {
    const clean = url.replace(/&amp;/g, '&')
    found.push(clean)
    try {
      found.push(decodeURIComponent(clean))
    } catch {
      // not percent-encoded text
    }
    // Unsubscribe tokens are base64url JSON before the dot; look inside.
    for (const part of clean.split(/[?&=./]/)) {
      const decoded = Buffer.from(part, 'base64url').toString()
      if (/^[\x20-\x7e]{12,}$/.test(decoded)) found.push(decoded)
    }
  }
  return found.join('\n')
}

const asRecipient = (w: World, k: Key) => ({ id: w.people[k].id, name: w.people[k].name, email: w.people[k].email ?? 'zoe@example.test' })

type Case = { label: string; kind: EmailKind; payload: object }
// One entry per kind.
const HOW: Record<EmailKind, (w: World, who: Key) => Case[]> = {
  sign_in: (_w, _k) => [
    { label: 'sign in', kind: 'sign_in', payload: { purpose: 'sign_in', next: '/' } },
    { label: 'sign in, already had an account', kind: 'sign_in', payload: { purpose: 'sign_in', next: '/', alreadyHadAccount: true } },
  ],
  sign_up: () => [{ label: 'sign up', kind: 'sign_up', payload: { next: '/welcome' } }],
  sensitive_link: () => [{ label: 'sensitive', kind: 'sensitive_link', payload: { purpose: 'sensitive' } }],
  email_change: () => [{ label: 'email change', kind: 'email_change', payload: { newEmail: 'new@example.test' } }],
  invitation: (w, k) => [
    { label: 'invitation', kind: 'invitation', payload: { eventId: w.eventId, personId: w.people[k].id, inviterId: w.people.alex.id } },
  ],
  comment: (w) =>
    (Object.keys(w.ideas) as (keyof World['ideas'])[]).flatMap((i) =>
      w.ideas[i].commentIds.map((commentId) => ({ label: `comment ${i}`, kind: 'comment' as const, payload: { ideaId: w.ideas[i].id, commentId } })),
    ),
  change_of_mind: (w) =>
    (Object.keys(w.ideas) as (keyof World['ideas'])[]).flatMap((i) =>
      [false, true].map((restored) => ({
        label: `change of mind ${i} ${restored}`, kind: 'change_of_mind' as const,
        payload: { ideaId: w.ideas[i].id, activityId: randomUUID(), restored },
      })),
    ),
  // Every person, the recipient included, with the payload the delete route builds. The recipient
  // is never mailed, so the template has to refuse them.
  deleted_gift: (w) =>
    (Object.keys(w.ideas) as (keyof World['ideas'])[]).map((i) => ({
      label: `deleted gift ${i}`, kind: 'deleted_gift' as const,
      payload: { title: w.ideas[i].title, recipientId: w.ideas[i].recipientId, eventId: w.eventId, own: w.ideas[i].recipientId === w.ideas[i].suggestedBy },
    })),
  bounce_back: (w) =>
    ['revoked', 'idea_deleted', 'sender_mismatch', 'no_access', 'empty', 'files_skipped', 'digest_reply', 'too_long', 'closed', 'rate_limited'].flatMap((reason) => [
      { label: `bounce ${reason}`, kind: 'bounce_back' as const, payload: { reason } },
      ...(Object.keys(w.ideas) as (keyof World['ideas'])[]).map((i) => ({
        label: `bounce ${reason} ${i}`, kind: 'bounce_back' as const, payload: { reason, ideaId: w.ideas[i].id },
      })),
    ]),
  digest: (w) => [{ label: 'digest', kind: 'digest', payload: { eventId: w.eventId, since: SINCE, until: NOW.toISOString() } }],
  photo_added: (w) => [{ label: 'photo added', kind: 'photo_added', payload: { uploaderId: w.people.alex.id } }],
  reminder: (w) => [{ label: 'reminder', kind: 'reminder', payload: { occurrenceId: w.occurrenceId } }],
}

beforeAll(async () => {
  world = await make()
  tokens = {}
  for (const k of Object.keys(world.people) as Key[]) if (world.people[k].email) tokens[k] = await tokenFor(world.people[k])
})

describe('every email kind, for every person', () => {
  it('covers every kind there is', () => {
    expect(Object.keys(HOW).sort()).toEqual([...EMAIL_KINDS].sort())
  })

  it('never shows anyone content hidden from them, in any field', async () => {
    const seen = new Set<string>()
    let photos = 0
    let rendered = 0
    let refused = 0
    let sawDigest = 0
    let sawReminder = 0
    for (const who of Object.keys(world.people) as Key[]) {
      const hidden = await hiddenFrom(world, who)
      for (const kind of EMAIL_KINDS) {
        for (const c of HOW[kind](world, who)) {
          let m: RenderedEmail
          try {
            m = await render(c.kind, c.payload, asRecipient(world, who), NOW)
          } catch (err) {
            // Refusing is the right answer where the person can't see the content.
            if (!(err instanceof Withheld)) throw err
            refused++
            continue
          }
          rendered++
          if (c.kind === 'digest') sawDigest++
          if (c.kind === 'reminder') sawReminder++
          const all = haystack(m)
          if (/\/storage\/v1\/object\/sign\//.test(all)) photos++
          for (const h of hidden) expect(all, `${c.label} for ${who} shows hidden "${h}"`).not.toContain(h)
          // A digest prints current titles, and never lists a deletion.
          if (c.kind === 'digest') {
            expect(all, `${c.label} for ${who}`).not.toContain(' DELETED')
            expect(all, `${c.label} for ${who}`).not.toMatch(/LEAK-[A-Z-]+ renamed/)
          }
          for (const marker of Object.values(MARK)) if (all.includes(marker)) seen.add(marker)
          // One person per email, and no way to widen it.
          expect(Object.keys(m.headers ?? {}).map((x) => x.toLowerCase())).not.toEqual(expect.arrayContaining(['cc']))
          expect(Object.keys(m.headers ?? {}).map((x) => x.toLowerCase())).not.toEqual(expect.arrayContaining(['bcc']))
        }
      }
    }
    // The test isn't vacuous: every marker reaches someone who may see it, and some mail is refused.
    expect([...seen].sort()).toEqual(Object.values(MARK).sort())
    expect(photos).toBeGreaterThan(0)
    expect(rendered).toBeGreaterThan(50)
    // Digests and reminders really were made, for people who may read them, and refused where there is nothing to say.
    expect(sawDigest).toBeGreaterThanOrEqual(4)
    expect(sawReminder).toBeGreaterThanOrEqual(5)
    expect(refused).toBeGreaterThan(10)
  })

  it('can catch the decider and giver markers: forcing one into mail for Priya fails the leak check', async () => {
    const hidden = await hiddenFrom(world, 'priya')
    expect(hidden).toContain(DECIDER)
    expect(hidden).toContain(GIVER)
    const leaks = (m: RenderedEmail) => hidden.filter((h) => haystack(m).includes(h))
    const priya = asRecipient(world, 'priya')
    // The invitation names whoever invited. Naming the decider or the giver as inviter forces the
    // marker into the mail, and the check must flag it.
    const inviting = async (inviter: Key) =>
      render('invitation', { eventId: world.eventId, personId: world.people.priya.id, inviterId: world.people[inviter].id }, priya, NOW)
    expect(leaks(await inviting('alex'))).toEqual([])
    expect(leaks(await inviting('dan'))).toContain(DECIDER)
    expect(leaks(await inviting('gwen'))).toContain(GIVER)
  })

  it('refuses deleted-gift mail to the person the gift was for', async () => {
    for (const c of (HOW.deleted_gift as (w: World, k: Key) => Case[])(world, 'priya')) {
      const forPriya = world.ideas[c.label.replace('deleted gift ', '') as keyof World['ideas']].recipientId === world.people.priya.id
      const outcome = render(c.kind, c.payload, asRecipient(world, 'priya'), NOW)
      if (forPriya) await expect(outcome, c.label).rejects.toBeInstanceOf(Withheld)
      else await expect(outcome, c.label).resolves.toBeDefined()
    }
  })

  it('refuses everything about ideas to a person who is not a participant', async () => {
    for (const c of [...(HOW.comment as (w: World) => Case[])(world), ...(HOW.change_of_mind as (w: World) => Case[])(world)]) {
      await expect(render(c.kind, c.payload, asRecipient(world, 'zoe'), NOW), c.label).rejects.toBeInstanceOf(Withheld)
    }
  })
})

// The audiences, through the real routes.
async function call(who: Key, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...bearer(tokens[who]) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  await backgroundSettled()
  return { status: res.status, text }
}

describe('who is emailed, through the real routes', () => {
  it('never sends the recipient anything about content hidden from them, whatever their email settings', async () => {
    for (const off of [false, true]) {
      const w = await make()
      const t: Record<string, string> = {}
      for (const k of Object.keys(w.people) as Key[]) if (w.people[k].email) t[k] = await tokenFor(w.people[k])
      tokens = t
      await sql`update people set all_email_off = ${off} where id = ${w.people.priya.id}`
      const sent: OutgoingMail[] = []
      setMailerForTest(async (m) => {
        sent.push(m)
        return { id: randomUUID() }
      })
      const viewOf = async () => (await call('priya', 'GET', `/occurrences/${w.occurrenceId}/view`)).text
      const priyaPage = async () =>
        (await call('priya', 'GET', `/ideas/${w.ideas.own.id}`)).text + (await call('priya', 'GET', `/ideas/${w.ideas.own.id}/comments`)).text
      const before = await viewOf()
      const outboxBefore = (await sql`select count(*)::int as n from email_outbox`)[0].n

      // Comments on an idea hidden from Priya, and on her own idea.
      expect((await call('alex', 'POST', `/ideas/${w.ideas.hidden.id}/comments`, { body: 'LEAK-ROUTE-1' })).status).toBe(201)
      expect((await call('sam', 'POST', `/ideas/${w.ideas.own.id}/comments`, { body: 'LEAK-ROUTE-2' })).status).toBe(201)
      // Decisions never email anyone at once.
      const queuedAfterComments = (await sql`select count(*)::int as n from email_outbox`)[0].n
      for (const id of [w.ideas.hidden.id, w.ideas.own.id]) {
        const body = id === w.ideas.hidden.id ? { decision: 'yes', giverIds: [w.people.sam.id, w.people.walt.id] } : { decision: 'no', giverIds: [] }
        const res = await call('walt', 'PUT', `/ideas/${id}/decision`, body)
        expect(res.status).toBe(200)
      }
      expect((await sql`select count(*)::int as n from email_outbox`)[0].n).toBe(queuedAfterComments)
      // Tagging her in a thread she can't see is refused, and sends her nothing.
      expect((await call('alex', 'POST', `/ideas/${w.ideas.hidden.id}/comments`, { body: 'LEAK-ROUTE-TAG', taggedIds: [w.people.priya.id] })).status).toBe(400)
      expect((await call('alex', 'POST', `/ideas/${w.ideas.own.id}/comments`, { body: 'LEAK-ROUTE-TAG', taggedIds: [w.people.priya.id] })).status).toBe(400)
      // Her own notes, change of mind, and restoring.
      expect((await call('priya', 'POST', `/ideas/${w.ideas.own.id}/comments`, { body: 'LEAK-ROUTE-NOTE' })).status).toBe(201)
      expect((await call('priya', 'POST', `/ideas/${w.ideas.own.id}/withdraw`)).status).toBe(200)
      expect((await call('priya', 'POST', `/ideas/${w.ideas.own.id}/restore`)).status).toBe(200)
      // Deleting the hidden idea tells its givers, not her.
      expect((await call('alex', 'DELETE', `/ideas/${w.ideas.hidden.id}`)).status).toBe(200)

      // The daily digest, with all of that behind it. Priya was only ever on the receiving end of
      // activity she can't see, or did it herself, so she has none; the others have plenty.
      // The routes ran on the real clock, so the digest runs two days on: its window ends well after them.
      const later = new Date(Date.now() + 2 * 86_400_000)
      await runDigests(later, { eventIds: [w.eventId] })
      const queued = await sql`select id from email_outbox where kind = 'digest' and person_id in ${sql(Object.values(w.people).map((p) => p.id))}`
      await flushOutbox(100, later, { ids: queued.map((r) => r.id) })
      expect(sent.filter((m) => m.subject.startsWith("What's new in")).length, 'digests were sent').toBeGreaterThan(0)

      const emailOf = (k: Key) => w.people[k].email!
      expect(sent.filter((m) => m.to === emailOf('priya')), `priya, email off=${off}`).toEqual([])
      expect(await sql`select 1 from email_outbox where person_id = ${w.people.priya.id}`).toHaveLength(0)
      expect(await sql`select 1 from email_outbox where person_id = ${w.people.zoe.id}`).toHaveLength(0)
      expect(sent.length).toBeGreaterThan(0)
      // Nothing that happened out of her sight shows on her pages.
      const page = await priyaPage()
      const view = await viewOf()
      // Her own note is on the page (so the check can fail); Sam's comment on her idea and the
      // comments on the idea hidden from her are not, on the page or in the occurrence view.
      expect(page).toContain('LEAK-ROUTE-NOTE')
      for (const hiddenText of ['LEAK-ROUTE-2', 'LEAK-ROUTE-1', 'LEAK-ROUTE-TAG', MARK.ownAlex, MARK.hiddenAlex, MARK.hiddenSam]) {
        expect(page, `her idea page shows "${hiddenText}"`).not.toContain(hiddenText)
        expect(view, `her view shows "${hiddenText}"`).not.toContain(hiddenText)
      }
      // Who is giving and who decided stay off her idea page.
      expect(page).not.toContain(DECIDER)
      expect(page).not.toContain(GIVER)
      // The deleted idea that was hidden from her stays hidden.
      expect((await call('priya', 'GET', `/ideas/${w.ideas.hidden.id}`)).status).toBe(404)
      expect(view).not.toContain(MARK.hiddenTitle)
      expect(before).not.toContain(MARK.hiddenTitle)
      expect((await sql`select count(*)::int as n from email_outbox`)[0].n).toBeGreaterThan(outboxBefore)

      // Every mail: one address, the right person, nothing hidden from that person.
      const byEmail = new Map((Object.keys(w.people) as Key[]).map((k) => [w.people[k].email, k]))
      for (const m of sent) {
        expect(m.to).not.toMatch(/[,;\s]/)
        const who = byEmail.get(m.to)!
        expect(who, m.to).toBeDefined()
        const all = haystack(m)
        for (const h of await hiddenFrom(w, who)) expect(all, `mail to ${who} (${m.subject})`).not.toContain(h)
      }
      // The people who should hear did.
      const kindsTo = (k: Key) => sent.filter((m) => m.to === emailOf(k)).map((m) => m.subject)
      expect(kindsTo('sam').length).toBeGreaterThan(0)
      expect(kindsTo('walt').some((s) => s.startsWith("A gift you're giving was deleted"))).toBe(true)
      expect(kindsTo('sam').some((s) => s.startsWith("A gift you're giving was deleted"))).toBe(true)
      expect(kindsTo('alex').some((s) => s.startsWith("A gift you're giving was deleted"))).toBe(false)
    }
  })

  it('sends change of mind to a giver who unsubscribed from the idea, unless all their email is off', async () => {
    const w = await make()
    tokens = {}
    for (const k of Object.keys(w.people) as Key[]) if (w.people[k].email) tokens[k] = await tokenFor(w.people[k])
    await sql`update idea_subscriptions set state = 'off' where idea_id = ${w.ideas.own.id} and person_id = ${w.people.sam.id}`
    const sent: OutgoingMail[] = []
    setMailerForTest(async (m) => {
      sent.push(m)
      return { id: randomUUID() }
    })
    expect((await call('priya', 'POST', `/ideas/${w.ideas.own.id}/withdraw`)).status).toBe(200)
    expect(sent.map((m) => m.to).sort()).toEqual([w.people.alex.email, w.people.sam.email, w.people.gwen.email].sort())
    sent.length = 0
    await sql`update people set all_email_off = true where id = ${w.people.sam.id}`
    expect((await call('priya', 'POST', `/ideas/${w.ideas.own.id}/restore`)).status).toBe(200)
    expect(sent.map((m) => m.to).sort()).toEqual([w.people.alex.email, w.people.gwen.email].sort())
  })
})
