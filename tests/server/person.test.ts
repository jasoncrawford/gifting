import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { sql, withTx } from '../../server/db.js'
import { Event } from '../../server/models/event.js'
import { Member } from '../../server/models/member.js'
import { Occurrence } from '../../server/models/occurrence.js'
import { Person } from '../../server/models/person.js'
import { christmasFixture, mothersDayFixture } from './helpers/fixtures.js'

const email = (tag: string) => `${tag}-${randomUUID().slice(0, 8)}@example.test`

async function merge(from: { id: string }, into: { id: string }) {
  const source = await Person.get(from.id)
  const target = await Person.get(into.id)
  await withTx((tx) => source!.mergeInto(target!, tx))
}

describe('Person finders', () => {
  it('get returns null for an unknown id', async () => {
    expect(await Person.get(randomUUID())).toBeNull()
  })

  it('ensure creates a person, then finds them again ignoring email case', async () => {
    const addr = email('Ruth')
    const created = await Person.ensure({ name: 'Ruth', email: addr })
    expect(created.email).toBe(addr)
    const again = await Person.ensure({ name: 'Someone else', email: addr.toUpperCase() })
    expect(again.id).toBe(created.id)
    expect(again.name).toBe('Ruth')
    expect(again.email).toBe(addr)
  })

  it('ensure works inside a transaction', async () => {
    const addr = email('tx')
    const person = await withTx((tx) => Person.ensure({ name: 'Tx', email: addr }, tx))
    expect((await Person.findByEmail(addr))?.id).toBe(person.id)
  })

  it('findByEmail ignores case and returns null when absent', async () => {
    const addr = email('Find')
    const p = await Person.ensure({ name: 'Find', email: addr })
    expect((await Person.findByEmail(addr.toUpperCase()))?.id).toBe(p.id)
    expect(await Person.findByEmail(email('nobody'))).toBeNull()
  })

  it('findByAuthUser finds the linked person', async () => {
    const auth = randomUUID()
    const [row] = await sql`insert into people (name, auth_user_id) values ('Linked', ${auth}) returning id`
    expect((await Person.findByAuthUser(auth))?.id).toBe(row.id)
    expect(await Person.findByAuthUser(randomUUID())).toBeNull()
  })
})

describe('Event, Occurrence and Member', () => {
  it('load the fixture rows', async () => {
    const f = await christmasFixture()
    const event = await Event.get(f.eventId)
    expect(event?.title).toBe('Christmas')
    expect(event?.creatorId).toBe(f.people.alex.id)
    expect(await Event.get(randomUUID())).toBeNull()

    const occurrences = await Occurrence.forEvent(f.eventId)
    expect(occurrences.map((o) => o.date)).toEqual(['2026-12-25'])
    expect((await Occurrence.get(f.occurrenceId))?.eventId).toBe(f.eventId)

    const members = await Member.forEvent(f.eventId)
    expect(members).toHaveLength(7)
    const zoe = await Member.get(f.eventId, f.people.zoe.id)
    expect(zoe?.getsGifts).toBe(true)
    expect(zoe?.participates).toBe(false)
    expect(zoe?.isParticipant).toBe(false)
    expect((await Member.get(f.eventId, f.people.alex.id))?.isParticipant).toBe(true)
    expect(await Member.get(f.eventId, randomUUID())).toBeNull()
  })

  it('a removed member is not a participant', async () => {
    const f = await christmasFixture()
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.sam.id}`
    expect((await Member.get(f.eventId, f.people.sam.id))?.isParticipant).toBe(false)
  })
})

describe('person.mergeInto', () => {
  it('moves memberships, ideas, comments, givers, tags and subscriptions to the target', async () => {
    const f = await christmasFixture()
    const other = await Person.ensure({ name: 'Sam again', email: email('sam2') })
    // Sam (in the fixture) is merged into a person who is in no event yet.
    await merge(f.people.sam, other)

    expect(await Person.get(f.people.sam.id)).toBeNull()
    expect(await Member.get(f.eventId, f.people.sam.id)).toBeNull()
    const member = await Member.get(f.eventId, other.id)
    expect(member?.isParticipant).toBe(true)

    const [comment] = await sql`select author_id from comments where id = ${f.ideas.scarfForPriya.commentIds[1]}`
    expect(comment.author_id).toBe(other.id)
    const givers = await sql`select person_id from idea_givers where idea_id = ${f.ideas.bootsForPriya.id}`
    expect(givers.map((g) => g.person_id)).toEqual([other.id])
    const [decided] = await sql`select decided_by from ideas where id = ${f.ideas.bootsForPriya.id}`
    expect(decided.decided_by).toBe(other.id)
    const subs = await sql`select person_id from idea_subscriptions where idea_id = ${f.ideas.scarfForPriya.id}`
    expect(subs.map((s) => s.person_id).sort()).toEqual([f.people.alex.id, other.id].sort())
  })

  it('moves suggestions, recipients, tags, tokens, outbox and activity', async () => {
    const f = await christmasFixture()
    const walt = f.people.walt.id
    const target = await Person.ensure({ name: 'Walter', email: email('walter') })
    await sql`insert into comment_tags (comment_id, person_id) values (${f.ideas.scarfForPriya.commentIds[0]}, ${walt})`
    await sql`insert into reply_tokens (person_id, token) values (${walt}, ${randomUUID()})`
    await sql`insert into login_tokens (person_id, token_hash, purpose, expires_at)
              values (${walt}, ${randomUUID()}, 'email_link', now())`
    await sql`insert into email_outbox (person_id, kind, dedupe_key) values (${walt}, 'digest', ${randomUUID()})`
    await sql`insert into activity_log (event_id, actor_id, kind) values (${f.eventId}, ${walt}, 'idea_added')`
    await sql`update events set creator_id = ${walt} where id = ${f.eventId}`

    await merge(f.people.walt, target)

    const one = async (q: Promise<{ n: number }[]>) => (await q)[0].n
    expect(await one(sql`select count(*)::int n from ideas where suggested_by = ${target.id} and title = 'Jigsaw puzzle'`)).toBe(1)
    expect(await one(sql`select count(*)::int n from comment_tags where person_id = ${target.id}`)).toBe(1)
    expect(await one(sql`select count(*)::int n from reply_tokens where person_id = ${target.id}`)).toBe(1)
    expect(await one(sql`select count(*)::int n from login_tokens where person_id = ${target.id}`)).toBe(1)
    expect(await one(sql`select count(*)::int n from email_outbox where person_id = ${target.id}`)).toBe(1)
    expect(await one(sql`select count(*)::int n from activity_log where actor_id = ${target.id}`)).toBe(1)
    expect((await Event.get(f.eventId))?.creatorId).toBe(target.id)
  })

  it('combines two memberships in the same event, ORing the toggles', async () => {
    const f = await mothersDayFixture()
    // Sam only participates; Ruth is a recipient and participant. Make Sam a participant-only
    // member and merge him into Mei (a recipient and participant): the result gets gifts and participates.
    await sql`update event_members set gets_gifts = false, participates = true
              where event_id = ${f.eventId} and person_id = ${f.people.mei.id}`
    await sql`update event_members set gets_gifts = true, participates = false
              where event_id = ${f.eventId} and person_id = ${f.people.sam.id}`

    await merge(f.people.sam, f.people.mei)

    const rows = await Member.forEvent(f.eventId)
    expect(rows.filter((m) => m.personId === f.people.sam.id)).toHaveLength(0)
    const mei = rows.filter((m) => m.personId === f.people.mei.id)
    expect(mei).toHaveLength(1)
    expect(mei[0].getsGifts).toBe(true)
    expect(mei[0].participates).toBe(true)
    expect(rows).toHaveLength(7)
  })

  it('un-removes the combined membership if either side was active', async () => {
    const f = await mothersDayFixture()
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.sam.id}`
    await merge(f.people.sam, f.people.walt)
    expect((await Member.get(f.eventId, f.people.walt.id))?.removedAt).toBeNull()
  })

  it('turns an idea the merged person suggested for the target into an own idea', async () => {
    const f = await mothersDayFixture()
    // Raj suggested the orchid for Mei; merging Raj into Mei makes it Mei's own idea.
    await merge(f.people.raj, f.people.mei)
    const [idea] = await sql`select recipient_id, suggested_by from ideas where id = ${f.ideas.flowersForMei.id}`
    expect(idea.suggested_by).toBe(f.people.mei.id)
    expect(idea.recipient_id).toBe(f.people.mei.id)
  })

  it('drops subscriptions to ideas whose recipient is now the target', async () => {
    const f = await christmasFixture()
    // Sam subscribed to the scarf for Priya. Merging Sam into Priya makes Priya its recipient.
    await merge(f.people.sam, f.people.priya)
    const subs = await sql`select person_id from idea_subscriptions where idea_id = ${f.ideas.scarfForPriya.id}`
    expect(subs.map((s) => s.person_id)).toEqual([f.people.alex.id])
    // Subscriptions on other people's ideas are kept.
    const own = await sql`select person_id from idea_subscriptions where idea_id = ${f.ideas.bootsForPriya.id}`
    expect(own.map((s) => s.person_id).sort()).toEqual([f.people.alex.id].sort())
  })

  it('removes the target from the givers of their own ideas', async () => {
    const f = await christmasFixture()
    // Alex is the giver of the scarf for Priya. Merge Alex into Priya: she can't be giving her own gift.
    await merge(f.people.alex, f.people.priya)
    const givers = await sql`select person_id from idea_givers where idea_id = ${f.ideas.scarfForPriya.id}`
    expect(givers).toEqual([])
    const [idea] = await sql`select decision from ideas where id = ${f.ideas.scarfForPriya.id}`
    expect(idea.decision).toBe('yes')
  })

  it('keeps one row when both people hold the same subscription', async () => {
    const f = await christmasFixture()
    // Alex and Sam both subscribe to the scarf; merging Sam into Alex must not collide.
    await merge(f.people.sam, f.people.alex)
    const subs = await sql`select person_id from idea_subscriptions where idea_id = ${f.ideas.scarfForPriya.id}`
    expect(subs.map((s) => s.person_id)).toEqual([f.people.alex.id])
  })

  it('takes over the auth link when the target has none', async () => {
    const auth = randomUUID()
    const a = await Person.ensure({ name: 'A', email: email('a') })
    const b = await Person.ensure({ name: 'B', email: email('b') })
    await sql`update people set auth_user_id = ${auth} where id = ${a.id}`
    await merge(a, b)
    expect((await Person.findByAuthUser(auth))?.id).toBe(b.id)
  })

  it('deletes the merged person', async () => {
    const a = await Person.ensure({ name: 'A', email: email('a') })
    const b = await Person.ensure({ name: 'B', email: email('b') })
    await merge(a, b)
    expect(await Person.get(a.id)).toBeNull()
    expect(await Person.get(b.id)).not.toBeNull()
  })
})
