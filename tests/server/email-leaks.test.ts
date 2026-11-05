import { randomUUID } from 'node:crypto'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { sql } from '../../server/db.js'
import { setMailerForTest, type OutgoingMail } from '../../server/email/mailer.js'
import { EMAIL_KINDS, render, Withheld, type EmailKind, type RenderedEmail } from '../../server/email/templates/index.js'
import { Member } from '../../server/models/member.js'
import { ideaAccess, canSeeComment } from '../../server/policy/visibility.js'
import { bearer, tokenFor } from './helpers/auth.js'
import { build, type Fixture } from './helpers/fixtures.js'

// The secrecy rule for email. Markers are planted in content that is hidden from some people, then
// every kind of email is generated for every person and the marker must never appear where it is
// hidden: subject, body, From, Reply-To, any header, or any link (including what a link's token
// says). A new email kind has to be added to HOW below, or this file fails.

afterEach(() => setMailerForTest(null))
const NOW = new Date('2026-11-04T15:00:00Z')

type World = Fixture<'alex' | 'priya' | 'sam' | 'ruth' | 'walt' | 'zoe', 'hidden' | 'own' | 'forZoe' | 'forRuth'>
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

let world: World
let tokens: Record<string, string>

async function make(): Promise<World> {
  return build({
    title: 'Leak Christmas',
    kind: 'christmas',
    date: '2026-12-25',
    creator: 'alex',
    members: {
      alex: { name: 'Alex', getsGifts: true, participates: true },
      priya: { name: 'Priya', getsGifts: true, participates: true },
      sam: { name: 'Sam', getsGifts: true, participates: true },
      ruth: { name: 'Ruth', getsGifts: true, participates: true },
      walt: { name: 'Walt', getsGifts: false, participates: true },
      zoe: { name: 'Zoe', getsGifts: true, participates: false, email: false },
    },
    ideas: {
      hidden: {
        recipient: 'priya', by: 'alex', title: MARK.hiddenTitle, decision: 'yes', decidedBy: 'sam', givers: ['sam', 'walt'],
        comments: [{ by: 'alex', body: MARK.hiddenAlex }, { by: 'sam', body: MARK.hiddenSam }],
        subscribers: ['alex', 'sam', 'walt'],
      },
      own: {
        recipient: 'priya', by: 'priya', title: MARK.ownTitle, decision: 'yes', decidedBy: 'sam', givers: ['sam'],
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
    for (const c of await sql`select id, body, author_id from comments where idea_id = ${idea.id}`) {
      if (!participant || !canSeeComment(v.id, facts, c.author_id)) hidden.push(c.body)
    }
  }
  return hidden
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
// One entry per kind. Digest and reminder arrive in Task 20, which replaces 'later' with its cases.
const HOW: Record<EmailKind, 'later' | ((w: World, who: Key) => Case[])> = {
  sign_in: (_w, _k) => [{ label: 'sign in', kind: 'sign_in', payload: { purpose: 'sign_in', next: '/' } }],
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
  // Only people who can be givers are sent this, and never the recipient, so the payload is
  // built from what the delete route builds: the title the givers already know.
  deleted_gift: (w, k) =>
    (Object.keys(w.ideas) as (keyof World['ideas'])[])
      .filter((i) => w.ideas[i].recipientId !== w.people[k].id)
      .map((i) => ({
        label: `deleted gift ${i}`, kind: 'deleted_gift' as const,
        payload: { title: w.ideas[i].title, recipientName: 'Someone', eventId: w.eventId },
      })),
  bounce_back: (w) =>
    ['revoked', 'idea_deleted', 'sender_mismatch', 'no_access', 'empty', 'files_skipped', 'digest_reply'].flatMap((reason) => [
      { label: `bounce ${reason}`, kind: 'bounce_back' as const, payload: { reason } },
      ...(Object.keys(w.ideas) as (keyof World['ideas'])[]).map((i) => ({
        label: `bounce ${reason} ${i}`, kind: 'bounce_back' as const, payload: { reason, ideaId: w.ideas[i].id },
      })),
    ]),
  digest: 'later',
  reminder: 'later',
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
    let rendered = 0
    let refused = 0
    for (const who of Object.keys(world.people) as Key[]) {
      const hidden = await hiddenFrom(world, who)
      for (const kind of EMAIL_KINDS) {
        const how = HOW[kind]
        if (how === 'later') {
          // The placeholder carries no content at all.
          const m = await render(kind, {}, asRecipient(world, who), NOW)
          for (const h of hidden) expect(haystack(m), `${kind} for ${who}`).not.toContain(h)
          continue
        }
        for (const c of how(world, who)) {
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
          const all = haystack(m)
          for (const h of hidden) expect(all, `${c.label} for ${who} shows hidden "${h}"`).not.toContain(h)
          for (const marker of Object.values(MARK)) if (all.includes(marker)) seen.add(marker)
          // One person per email, and no way to widen it.
          expect(Object.keys(m.headers ?? {}).map((x) => x.toLowerCase())).not.toEqual(expect.arrayContaining(['cc']))
          expect(Object.keys(m.headers ?? {}).map((x) => x.toLowerCase())).not.toEqual(expect.arrayContaining(['bcc']))
        }
      }
    }
    // The test isn't vacuous: every marker reaches someone who may see it, and some mail is refused.
    expect([...seen].sort()).toEqual(Object.values(MARK).sort())
    expect(rendered).toBeGreaterThan(50)
    expect(refused).toBeGreaterThan(10)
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
      const priyaPage = async () => (await call('priya', 'GET', `/ideas/${w.ideas.own.id}`)).text
      const before = [await viewOf(), await priyaPage()]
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
      // Her own notes, change of mind, and restoring.
      expect((await call('priya', 'POST', `/ideas/${w.ideas.own.id}/comments`, { body: 'LEAK-ROUTE-NOTE' })).status).toBe(201)
      expect((await call('priya', 'POST', `/ideas/${w.ideas.own.id}/withdraw`)).status).toBe(200)
      expect((await call('priya', 'POST', `/ideas/${w.ideas.own.id}/restore`)).status).toBe(200)
      // Deleting the hidden idea tells its givers, not her.
      expect((await call('alex', 'DELETE', `/ideas/${w.ideas.hidden.id}`)).status).toBe(200)

      const emailOf = (k: Key) => w.people[k].email!
      expect(sent.filter((m) => m.to === emailOf('priya')), `priya, email off=${off}`).toEqual([])
      expect(await sql`select 1 from email_outbox where person_id = ${w.people.priya.id}`).toHaveLength(0)
      expect(await sql`select 1 from email_outbox where person_id = ${w.people.zoe.id}`).toHaveLength(0)
      expect(sent.length).toBeGreaterThan(0)
      // Her pages are the same bytes whatever others did, except for what she can see changing.
      expect(await priyaPage()).not.toContain('LEAK-ROUTE-1')
      expect(await viewOf()).not.toContain(MARK.hiddenTitle)
      expect(before[0]).not.toContain(MARK.hiddenTitle)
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
    expect(sent.map((m) => m.to).sort()).toEqual([w.people.alex.email, w.people.sam.email].sort())
    sent.length = 0
    await sql`update people set all_email_off = true where id = ${w.people.sam.id}`
    expect((await call('priya', 'POST', `/ideas/${w.ideas.own.id}/restore`)).status).toBe(200)
    expect(sent.map((m) => m.to)).toEqual([w.people.alex.email])
  })
})
