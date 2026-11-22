import { randomUUID } from 'node:crypto'
import { sql } from '../../../server/db.js'

// Fixtures for the three worked examples in REQUIREMENTS.md. They insert with
// raw SQL because the later models don't exist yet. Every call uses fresh
// emails, so fixtures can be built any number of times in one test run.

// Far-future dates with the same calendar as the dates they stand for, so a suite that runs on the
// real clock never finds a fixture's occasion over. 2082-12-25 is a Friday; 2083-03-14 and
// 2083-05-09 are Sundays.
export const CHRISTMAS = '2082-12-25'
export const BIRTHDAY = '2083-03-14'
export const MOTHERS_DAY = '2083-05-09'

export type FixturePerson = { id: string; name: string; email: string | null }
export type FixtureIdea = {
  id: string
  title: string
  recipientId: string
  suggestedBy: string
  commentIds: string[]
}
export type Fixture<P extends string, I extends string> = {
  people: Record<P, FixturePerson>
  eventId: string
  occurrenceId: string
  ideas: Record<I, FixtureIdea>
}

type MemberSpec = { name: string; getsGifts: boolean; participates: boolean; email?: false }
type IdeaSpec = {
  recipient: string
  by: string
  title: string
  decision?: 'yes' | 'no'
  decidedBy?: string
  givers?: string[]
  comments?: { by: string; body: string }[]
  subscribers?: string[]
}
export type Spec<P extends string, I extends string> = {
  title: string
  kind: string
  date: string
  creator: NoInfer<P>
  members: Record<P, MemberSpec>
  ideas: Record<I, IdeaSpec & { recipient: NoInfer<P>; by: NoInfer<P> }>
}

const suffix = () => randomUUID().slice(0, 8)

export async function build<P extends string, I extends string>(spec: Spec<P, I>): Promise<Fixture<P, I>> {
  const people = {} as Record<P, FixturePerson>
  for (const key of Object.keys(spec.members) as P[]) {
    const m = spec.members[key]
    const email = m.email === false ? null : `${key.toLowerCase()}-${suffix()}@example.test`
    const [row] = await sql`
      insert into people (name, email) values (${m.name}, ${email}) returning id`
    people[key] = { id: row.id, name: m.name, email }
  }

  const [event] = await sql`
    insert into events (creator_id, title, kind)
    values (${people[spec.creator].id}, ${spec.title}, ${spec.kind}) returning id`
  const [occurrence] = await sql`
    insert into occurrences (event_id, date) values (${event.id}, ${spec.date}) returning id`

  for (const key of Object.keys(spec.members) as P[]) {
    const m = spec.members[key]
    await sql`
      insert into event_members (event_id, person_id, gets_gifts, participates)
      values (${event.id}, ${people[key].id}, ${m.getsGifts}, ${m.participates})`
  }

  const ideas = {} as Record<I, FixtureIdea>
  let position = 0
  for (const key of Object.keys(spec.ideas) as I[]) {
    const i = spec.ideas[key] as IdeaSpec & { recipient: P; by: P }
    position += 1
    const isOwn = i.recipient === i.by
    const [row] = await sql`
      insert into ideas (occurrence_id, recipient_id, suggested_by, title, email_subject,
                         group_position, recipient_position, decision, decided_by, decided_at)
      values (${occurrence.id}, ${people[i.recipient].id}, ${people[i.by].id}, ${i.title},
              ${`Idea for ${people[i.recipient].name}: ${i.title}`},
              ${position}, ${isOwn ? position : null}, ${i.decision ?? 'considering'},
              ${i.decision ? people[(i.decidedBy ?? i.by) as P].id : null},
              ${i.decision ? sql`now()` : null})
      returning id`
    for (const g of i.givers ?? []) {
      await sql`insert into idea_givers (idea_id, person_id) values (${row.id}, ${people[g as P].id})`
    }
    const commentIds: string[] = []
    for (const c of i.comments ?? []) {
      const [comment] = await sql`
        insert into comments (idea_id, author_id, body)
        values (${row.id}, ${people[c.by as P].id}, ${c.body}) returning id`
      commentIds.push(comment.id)
    }
    for (const s of i.subscribers ?? []) {
      await sql`
        insert into idea_subscriptions (idea_id, person_id, state)
        values (${row.id}, ${people[s as P].id}, 'on')`
    }
    ideas[key] = {
      id: row.id,
      title: i.title,
      recipientId: people[i.recipient].id,
      suggestedBy: people[i.by].id,
      commentIds,
    }
  }
  return { people, eventId: event.id, occurrenceId: occurrence.id, ideas }
}

// Christmas: me, my wife, my brother and sister-in-law, my parents and my
// wife's parents are all recipients and participants. 4-year-old Zoe is a
// recipient only and has no email.
export function christmasFixture() {
  return build({
    title: 'Christmas',
    kind: 'christmas',
    date: CHRISTMAS,
    creator: 'alex',
    members: {
      alex: { name: 'Alex', getsGifts: true, participates: true },
      priya: { name: 'Priya', getsGifts: true, participates: true },
      sam: { name: 'Sam', getsGifts: true, participates: true },
      dana: { name: 'Dana', getsGifts: true, participates: true },
      ruth: { name: 'Ruth', getsGifts: true, participates: true },
      walt: { name: 'Walt', getsGifts: true, participates: true },
      mei: { name: 'Mei', getsGifts: true, participates: true },
      raj: { name: 'Raj', getsGifts: true, participates: true },
      zoe: { name: 'Zoe', getsGifts: true, participates: false, email: false },
    },
    ideas: {
      // Someone else's idea for Priya: comments, a yes, and a giver. Priya can't see any of it.
      scarfForPriya: {
        recipient: 'priya',
        by: 'alex',
        title: 'Wool scarf',
        decision: 'yes',
        givers: ['alex'],
        comments: [
          { by: 'alex', body: 'The grey one from that shop on Main Street.' },
          { by: 'sam', body: 'She mentioned liking green more.' },
        ],
        subscribers: ['alex', 'sam'],
      },
      // Priya's own idea: her notes, others' comments (hidden from her), and a decision (hidden from her).
      bootsForPriya: {
        recipient: 'priya',
        by: 'priya',
        title: 'Waterproof boots',
        decision: 'yes',
        decidedBy: 'sam',
        givers: ['sam'],
        comments: [
          { by: 'priya', body: 'Size 8, any dark colour is fine.' },
          { by: 'alex', body: 'Checking the sales.' },
          { by: 'sam', body: 'I will get these.' },
        ],
        subscribers: ['alex'],
      },
      // Zoe doesn't participate: only the others ever see her ideas.
      dollhouseForZoe: {
        recipient: 'zoe',
        by: 'priya',
        title: 'Wooden dollhouse',
        comments: [{ by: 'alex', body: 'Maybe the smaller one.' }],
      },
      puzzleForRuth: { recipient: 'ruth', by: 'walt', title: 'Jigsaw puzzle' },
    },
  })
}

// Birthday: the teenage nephew is the only recipient; everyone else participates.
export function birthdayFixture() {
  return build({
    title: "Theo's birthday",
    kind: 'birthday',
    date: BIRTHDAY,
    creator: 'alex',
    members: {
      alex: { name: 'Alex', getsGifts: false, participates: true },
      theo: { name: 'Theo', getsGifts: true, participates: true },
      ben: { name: 'Ben', getsGifts: false, participates: true },
      carla: { name: 'Carla', getsGifts: false, participates: true },
      priya: { name: 'Priya', getsGifts: false, participates: true },
      ruth: { name: 'Ruth', getsGifts: false, participates: true },
      walt: { name: 'Walt', getsGifts: false, participates: true },
    },
    ideas: {
      legoForTheo: {
        recipient: 'theo',
        by: 'alex',
        title: 'Lego set',
        decision: 'yes',
        givers: ['alex', 'priya'],
        comments: [{ by: 'priya', body: 'Is he still into those?' }],
      },
      gameForTheo: {
        recipient: 'theo',
        by: 'theo',
        title: 'Video game',
        comments: [{ by: 'theo', body: 'The new racing one.' }],
      },
    },
  })
}

// Mother's Day: the moms are recipients and participants; the others only participate.
export function mothersDayFixture() {
  return build({
    title: "Mother's Day",
    kind: 'mothers_day',
    date: MOTHERS_DAY,
    creator: 'alex',
    members: {
      alex: { name: 'Alex', getsGifts: false, participates: true },
      sam: { name: 'Sam', getsGifts: false, participates: true },
      walt: { name: 'Walt', getsGifts: false, participates: true },
      raj: { name: 'Raj', getsGifts: false, participates: true },
      ruth: { name: 'Ruth', getsGifts: true, participates: true },
      priya: { name: 'Priya', getsGifts: true, participates: true },
      mei: { name: 'Mei', getsGifts: true, participates: true },
      dana: { name: 'Dana', getsGifts: true, participates: true },
    },
    ideas: {
      spaForRuth: {
        recipient: 'ruth',
        by: 'alex',
        title: 'Spa day',
        decision: 'yes',
        givers: ['alex', 'sam'],
        comments: [{ by: 'sam', body: 'Count me in.' }],
      },
      bookForRuth: {
        recipient: 'ruth',
        by: 'ruth',
        title: 'Garden book',
        comments: [{ by: 'ruth', body: 'The one with the roses.' }],
      },
      teaForPriya: { recipient: 'priya', by: 'ruth', title: 'Tea sampler' },
      flowersForMei: { recipient: 'mei', by: 'raj', title: 'Orchid' },
    },
  })
}
