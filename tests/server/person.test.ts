import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { sql, withTx } from '../../server/db.js'
import { Event } from '../../server/models/event.js'
import { Member } from '../../server/models/member.js'
import { Occurrence } from '../../server/models/occurrence.js'
import { Person } from '../../server/models/person.js'
import { christmasFixture, CHRISTMAS, mothersDayFixture } from './helpers/fixtures.js'

const email = (tag: string) => `${tag}-${randomUUID().slice(0, 8)}@example.test`

async function merge(from: { id: string }, into: { id: string }) {
  const source = await Person.get(from.id)
  const target = await Person.get(into.id)
  await withTx((tx) => source!.mergeInto(target!, new Date(), tx))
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
    expect(occurrences.map((o) => o.date)).toEqual([CHRISTMAS])
    expect((await Occurrence.get(f.occurrenceId))?.eventId).toBe(f.eventId)

    const members = await Member.forEvent(f.eventId)
    expect(members).toHaveLength(9)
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
              values (${walt}, ${randomUUID()}, 'email_link', now() + interval '30 days')`
    await sql`insert into email_outbox (person_id, kind, dedupe_key) values (${walt}, 'digest', ${randomUUID()})`
    await sql`insert into activity_log (event_id, actor_id, kind) values (${f.eventId}, ${walt}, 'idea_added')`
    await sql`update events set creator_id = ${walt} where id = ${f.eventId}`

    await merge(f.people.walt, target)

    const one = async (q: Promise<{ n: number }[]>) => (await q)[0].n
    expect(await one(sql`select count(*)::int n from ideas where suggested_by = ${target.id} and title = 'Jigsaw puzzle'`)).toBe(1)
    expect(await one(sql`select count(*)::int n from comment_tags where person_id = ${target.id}`)).toBe(1)
    // Links the merged person held end with them: anyone holding one must not become the target.
    expect(await one(sql`select count(*)::int n from reply_tokens where person_id = ${target.id} and revoked_at is null`)).toBe(0)
    expect(await one(sql`select count(*)::int n from login_tokens where person_id = ${target.id} and expires_at > now()`)).toBe(0)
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

  describe('removed members', () => {
    const setup = async (targetRemoved: boolean, sourceRemoved: boolean) => {
      const f = await mothersDayFixture()
      // Walt (target) participates only; Mei (source) gets gifts only.
      const set = (id: string, gets: boolean, part: boolean, removed: boolean) =>
        sql`update event_members set gets_gifts = ${gets}, participates = ${part},
              removed_at = ${removed ? sql`now()` : null}
            where event_id = ${f.eventId} and person_id = ${id}`
      await set(f.people.walt.id, false, true, targetRemoved)
      await set(f.people.mei.id, true, false, sourceRemoved)
      await merge(f.people.mei, f.people.walt)
      return (await Member.get(f.eventId, f.people.walt.id))!
    }

    it('target removed, source active: only the source toggles survive', async () => {
      const m = await setup(true, false)
      expect([m.removedAt, m.getsGifts, m.participates]).toEqual([null, true, false])
    })

    it('target active, source removed: only the target toggles survive', async () => {
      const m = await setup(false, true)
      expect([m.removedAt, m.getsGifts, m.participates]).toEqual([null, false, true])
    })

    it('both removed: stays removed, toggles ORed', async () => {
      const m = await setup(true, true)
      expect(m.removedAt).not.toBeNull()
      expect([m.getsGifts, m.participates]).toEqual([true, true])
    })
  })

  it('turns an idea the merged person suggested for the target into an own idea', async () => {
    const f = await mothersDayFixture()
    // Raj suggested the orchid for Mei; merging Raj into Mei makes it Mei's own idea.
    await merge(f.people.raj, f.people.mei)
    const [idea] = await sql`select recipient_id, suggested_by from ideas where id = ${f.ideas.flowersForMei.id}`
    expect(idea.suggested_by).toBe(f.people.mei.id)
    expect(idea.recipient_id).toBe(f.people.mei.id)
  })

  it('gives newly own ideas a recipient position after the existing ones', async () => {
    const f = await mothersDayFixture()
    await sql`update ideas set recipient_position = 7 where id = ${f.ideas.bookForRuth.id}`
    // Alex suggested the spa day for Ruth; merging Alex into Ruth makes it hers.
    await merge(f.people.alex, f.people.ruth)
    const [spa] = await sql`select recipient_position p from ideas where id = ${f.ideas.spaForRuth.id}`
    expect(spa.p).toBe(8)
    const [book] = await sql`select recipient_position p from ideas where id = ${f.ideas.bookForRuth.id}`
    expect(book.p).toBe(7)
  })

  it('drops subscriptions to ideas whose recipient is now the target, keeping others', async () => {
    const f = await christmasFixture()
    // Sam also follows the boots for Priya and Ruth's puzzle. Merging Sam into Priya
    // makes Priya the recipient of the scarf and boots, but not the puzzle.
    await sql`insert into idea_subscriptions (idea_id, person_id, state)
              values (${f.ideas.bootsForPriya.id}, ${f.people.sam.id}, 'on'),
                     (${f.ideas.puzzleForRuth.id}, ${f.people.sam.id}, 'on')`
    await merge(f.people.sam, f.people.priya)
    const subs = (id: string) =>
      sql`select person_id from idea_subscriptions where idea_id = ${id}`.then((r) => r.map((x) => x.person_id))
    expect(await subs(f.ideas.scarfForPriya.id)).toEqual([f.people.alex.id])
    expect(await subs(f.ideas.bootsForPriya.id)).toEqual([f.people.alex.id])
    expect(await subs(f.ideas.puzzleForRuth.id)).toEqual([f.people.priya.id])
  })

  it('reverse direction: drops the target\'s own subscription, giving and tags on the merged person\'s ideas', async () => {
    const f = await christmasFixture()
    const idea = f.ideas.puzzleForRuth
    const comment = (await sql`insert into comments (idea_id, author_id, body)
                               values (${idea.id}, ${f.people.walt.id}, 'x') returning id`)[0]
    const priya = f.people.priya.id
    await sql`insert into idea_subscriptions (idea_id, person_id, state) values (${idea.id}, ${priya}, 'on')`
    await sql`insert into idea_givers (idea_id, person_id) values (${idea.id}, ${priya})`
    await sql`insert into comment_tags (comment_id, person_id) values (${comment.id}, ${priya})`
    // Priya already follows, gives on and is tagged on Ruth's puzzle; merge Ruth into Priya.
    await merge(f.people.ruth, f.people.priya)
    const n = async (q: Promise<{ n: number }[]>) => (await q)[0].n
    expect(await n(sql`select count(*)::int n from idea_subscriptions where idea_id = ${idea.id}`)).toBe(0)
    expect(await n(sql`select count(*)::int n from idea_givers where idea_id = ${idea.id}`)).toBe(0)
    expect(await n(sql`select count(*)::int n from comment_tags where comment_id = ${comment.id}`)).toBe(0)
  })

  it('revokes every reply address the merged person held, and the target\'s for ideas now hidden from them', async () => {
    const f = await christmasFixture()
    const priya = f.people.priya.id
    const add = async (ideaId: string, personId: string) =>
      (await sql`insert into reply_tokens (person_id, idea_id, token) values (${personId}, ${ideaId}, ${randomUUID()})
                 returning id`)[0].id as string
    const hidden = await add(f.ideas.scarfForPriya.id, f.people.sam.id) // moves to Priya
    const merged = await add(f.ideas.puzzleForRuth.id, f.people.sam.id) // Sam's: visible to Priya, but it was Sam's
    const own = await add(f.ideas.bootsForPriya.id, priya) // Priya's own idea
    const existing = await add(f.ideas.puzzleForRuth.id, priya) // unrelated: stays live
    const existingHidden = await add(f.ideas.scarfForPriya.id, priya) // Priya already had one
    await merge(f.people.sam, f.people.priya)
    const revoked = async (id: string) => (await sql`select revoked_at from reply_tokens where id = ${id}`)[0].revoked_at
    expect(await revoked(hidden)).not.toBeNull()
    expect(await revoked(merged)).not.toBeNull()
    expect(await revoked(existingHidden)).not.toBeNull()
    expect(await revoked(own)).toBeNull()
    expect(await revoked(existing)).toBeNull()
  })

  it('survives both people having posted with the same Message-ID, which a sender chooses', async () => {
    const f = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const mid = `<${randomUUID()}@attacker.test>`
    for (const author of [f.people.alex.id, f.people.ruth.id]) {
      await sql`insert into comments (idea_id, author_id, body, source, email_message_id) values (${idea.id}, ${author}, 'x', 'email', ${mid})`
    }
    await merge(f.people.alex, f.people.ruth)
    const rows = await sql`select author_id from comments where idea_id = ${idea.id} and source = 'email' and body = 'x'`
    expect(rows.map((r) => r.author_id)).toEqual([f.people.ruth.id, f.people.ruth.id])
    expect(await sql`select 1 from comments where email_message_id = ${mid}`).toHaveLength(1)
  })

  it('removes the target from comment tags on ideas they now receive', async () => {
    const f = await christmasFixture()
    // Sam is tagged on a comment on the scarf for Priya; merging Sam into Priya must drop it.
    await sql`insert into comment_tags (comment_id, person_id) values (${f.ideas.scarfForPriya.commentIds[0]}, ${f.people.sam.id})`
    await merge(f.people.sam, f.people.priya)
    const rows = await sql`select 1 from comment_tags where comment_id = ${f.ideas.scarfForPriya.commentIds[0]}`
    expect(rows).toHaveLength(0)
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
