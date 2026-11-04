import { sql, type Db } from '../db.js'
import { ideaAccess, type IdeaFacts } from '../policy/visibility.js'
import { personRef, type PersonRef } from '../routes/people.js'
import { Event } from './event.js'
import { Member } from './member.js'
import { Occurrence } from './occurrence.js'
import { Person } from './person.js'

export type GroupIdeaView = {
  id: string
  title: string
  recipientId: string
  suggestedBy: string
  isOwn: boolean
  commentCount: number
  decision: 'considering' | 'yes' | 'no'
  givers: PersonRef[]
  withdrawn: boolean
  sunk: boolean
}
// What a recipient sees of their own idea. No other fields, ever.
export type OwnIdeaView = { id: string; title: string; withdrawn: boolean }
export type EventView = {
  wishList: OwnIdeaView[] | null
  recipients: { person: PersonRef; ideas: GroupIdeaView[] }[]
}
export type VisibleIdea = { access: 'group'; idea: GroupIdeaView } | { access: 'own'; idea: OwnIdeaView }

type Row = {
  id: string
  occurrence_id: string
  event_id: string
  recipient_id: string
  suggested_by: string
  title: string
  email_subject: string
  group_position: number
  recipient_position: number | null
  decision: 'considering' | 'yes' | 'no'
  withdrawn_at: Date | null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MIN_GAP = 1e-9
const SUBJECT_MAX = 149

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

export type MoveList = 'group' | 'recipient'
export type Neighbors = { beforeId?: string; afterId?: string }

export class Idea {
  constructor(
    readonly id: string,
    readonly occurrenceId: string,
    readonly eventId: string,
    readonly recipientId: string,
    readonly suggestedBy: string,
    readonly title: string,
    readonly emailSubject: string,
    readonly groupPosition: number,
    readonly recipientPosition: number | null,
    readonly decision: 'considering' | 'yes' | 'no',
    readonly withdrawnAt: Date | null,
  ) {}

  static fromRow(r: Row): Idea {
    return new Idea(
      r.id, r.occurrence_id, r.event_id, r.recipient_id, r.suggested_by, r.title, r.email_subject,
      r.group_position, r.recipient_position, r.decision, r.withdrawn_at,
    )
  }

  get isOwn(): boolean {
    return this.suggestedBy === this.recipientId
  }

  get withdrawn(): boolean {
    return this.withdrawnAt !== null
  }

  static async find(id: string, db: Db = sql): Promise<Idea | null> {
    if (!UUID.test(id)) return null
    const [row] = await db<Row[]>`
      select i.*, o.event_id from ideas i join occurrences o on o.id = i.occurrence_id where i.id = ${id}`
    return row ? Idea.fromRow(row) : null
  }

  // The one path to a single idea for a viewer. Null covers every way it can be out of reach:
  // no such idea, a deleted event, a viewer who isn't a current participant, and an idea the
  // secrecy policy hides from them. Callers can't tell these apart, and neither can the viewer.
  static async resolve(
    viewer: Person,
    id: string,
    db: Db = sql,
  ): Promise<{ idea: Idea; facts: IdeaFacts; access: 'group' | 'own' } | null> {
    const idea = await Idea.find(id, db)
    if (!idea) return null
    const [event, member] = await Promise.all([Event.getLive(idea.eventId, db), Member.get(idea.eventId, viewer.id, db)])
    if (!event || !member?.isParticipant) return null
    const facts = await Member.ideaFacts(idea.eventId, idea, db)
    const access = ideaAccess(viewer.id, facts)
    return access === 'none' ? null : { idea, facts, access }
  }

  static async visible(viewer: Person, id: string, db: Db = sql): Promise<VisibleIdea | null> {
    const found = await Idea.resolve(viewer, id, db)
    if (!found) return null
    if (found.access === 'own') return { access: 'own', idea: ownView(found.idea) }
    return { access: 'group', idea: (await groupViews([found.idea], db))[0] }
  }

  // The event page for one viewer: their wish list if they get gifts, and a card for each other
  // active recipient. Everything is filtered through ideaAccess, and the order depends only on
  // what the viewer may see, so hidden activity can't change a byte of it.
  static async eventView(viewer: Person, occurrenceId: string, db: Db = sql): Promise<EventView> {
    const occurrence = await Occurrence.get(occurrenceId, db)
    if (!occurrence) throw new Error(`No occurrence ${occurrenceId}`)
    const members = await Member.current(occurrence.eventId, db)
    const byPerson = new Map(members.map((m) => [m.personId, m]))
    const rows = await db<Row[]>`
      select i.*, ${occurrence.eventId}::uuid as event_id from ideas i where i.occurrence_id = ${occurrenceId}`
    const ideas = rows.map(Idea.fromRow)

    const own: Idea[] = []
    const group = new Map<string, Idea[]>()
    for (const idea of ideas) {
      const access = ideaAccess(viewer.id, Member.factsFrom(byPerson.get(idea.recipientId), idea))
      if (access === 'own') own.push(idea)
      else if (access === 'group') group.set(idea.recipientId, [...(group.get(idea.recipientId) ?? []), idea])
    }

    const wishList = byPerson.get(viewer.id)?.getsGifts
      ? own
          .sort((a, b) => Number(a.withdrawn) - Number(b.withdrawn) || a.recipientPosition! - b.recipientPosition! || byId(a, b))
          .map(ownView)
      : null

    const recipientIds = members.filter((m) => m.getsGifts && m.personId !== viewer.id).map((m) => m.personId)
    const views = new Map((await groupViews([...group.values()].flat(), db)).map((v) => [v.id, v]))
    const people = new Map((await Person.getMany(recipientIds, db)).map((p) => [p.id, p]))
    const recipients = recipientIds.flatMap((id) => {
      const person = people.get(id)
      if (!person) return []
      const list = (group.get(id) ?? [])
        .sort((a, b) => Number(views.get(a.id)!.sunk) - Number(views.get(b.id)!.sunk) || a.groupPosition - b.groupPosition || byId(a, b))
        .map((i) => views.get(i.id)!)
      return [{ person: personRef(person), ideas: list }]
    })
    return { wishList, recipients }
  }

  // "Gift idea for Priya: Wool scarf", capped so the subject stays under 150 characters.
  static subjectFor(recipientName: string, title: string): string {
    const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()
    const chars = [...`Gift idea for ${clean(recipientName)}: ${title}`]
    return chars.length <= SUBJECT_MAX ? chars.join('') : `${chars.slice(0, SUBJECT_MAX - 1).join('').trimEnd()}…`
  }

  // Adds an idea at the end of the recipient's group list, and of their own list if it is theirs.
  static async create(
    input: { occurrenceId: string; recipient: Person; suggestedBy: string; title: string },
    at: Date,
    tx: Db,
  ): Promise<Idea> {
    const { occurrenceId, recipient, suggestedBy, title } = input
    const isOwn = recipient.id === suggestedBy
    await Idea.lock(tx, occurrenceId, recipient.id, 'group')
    if (isOwn) await Idea.lock(tx, occurrenceId, recipient.id, 'recipient')
    const [{ last }] = await tx`
      select coalesce(max(group_position), 0) as last from ideas
      where occurrence_id = ${occurrenceId} and recipient_id = ${recipient.id}`
    let recipientPosition: number | null = null
    if (isOwn) {
      const [{ ownLast }] = await tx`
        select coalesce(max(recipient_position), 0) as "ownLast" from ideas
        where occurrence_id = ${occurrenceId} and recipient_id = ${recipient.id} and suggested_by = recipient_id`
      recipientPosition = ownLast + 1
    }
    const [row] = await tx<Row[]>`
      insert into ideas (occurrence_id, recipient_id, suggested_by, title, email_subject,
                         group_position, recipient_position, created_at, updated_at)
      values (${occurrenceId}, ${recipient.id}, ${suggestedBy}, ${title}, ${Idea.subjectFor(recipient.name, title)},
              ${last + 1}, ${recipientPosition}, ${at}, ${at})
      returning *, (select event_id from occurrences where id = ${occurrenceId}) as event_id`
    return Idea.fromRow(row)
  }

  async rename(title: string, at: Date, tx: Db): Promise<void> {
    await tx`update ideas set title = ${title}, updated_at = ${at} where id = ${this.id}`
  }

  // One list is locked at a time, so two moves in it run one after the other.
  private static async lock(tx: Db, occurrenceId: string, recipientId: string, list: MoveList): Promise<void> {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`ideas:${occurrenceId}:${recipientId}:${list}`}, 0))`
  }

  // Puts the idea just before `beforeId` or just after `afterId`, in the group list (group_position)
  // or the recipient's own list (recipient_position). Returns false if a neighbor isn't in that list.
  // A move that would leave a gap under 1e-9 renumbers the whole list in the same transaction.
  async move(list: MoveList, to: Neighbors, at: Date, tx: Db): Promise<boolean> {
    if (to.beforeId === undefined && to.afterId === undefined) return false
    await Idea.lock(tx, this.occurrenceId, this.recipientId, list)
    const rows =
      list === 'group'
        ? await tx<{ id: string; pos: number }[]>`
            select id, group_position as pos from ideas
            where occurrence_id = ${this.occurrenceId} and recipient_id = ${this.recipientId}
            order by group_position, id for update`
        : await tx<{ id: string; pos: number }[]>`
            select id, recipient_position as pos from ideas
            where occurrence_id = ${this.occurrenceId} and recipient_id = ${this.recipientId}
              and suggested_by = recipient_id and recipient_position is not null
            order by recipient_position, id for update`
    if (!rows.some((r) => r.id === this.id)) return false
    const others = rows.filter((r) => r.id !== this.id)
    const indexOf = (id: string) => others.findIndex((r) => r.id === id)
    const before = to.beforeId === undefined ? -1 : indexOf(to.beforeId)
    const after = to.afterId === undefined ? -1 : indexOf(to.afterId)
    if ((to.beforeId !== undefined && before < 0) || (to.afterId !== undefined && after < 0)) return false
    const index = to.afterId !== undefined ? after + 1 : before
    const prev = others[index - 1]?.pos
    const next = others[index]?.pos
    let pos: number
    if (prev === undefined) pos = next === undefined ? 1 : next - 1
    else if (next === undefined) pos = prev + 1
    else pos = (prev + next) / 2

    const crowded = prev !== undefined && next !== undefined && (pos - prev < MIN_GAP || next - pos < MIN_GAP)
    const write = (id: string, p: number) =>
      list === 'group'
        ? tx`update ideas set group_position = ${p}, updated_at = ${at} where id = ${id}`
        : tx`update ideas set recipient_position = ${p}, updated_at = ${at} where id = ${id}`
    if (!crowded) {
      await write(this.id, pos)
      return true
    }
    const order = [...others.slice(0, index), { id: this.id }, ...others.slice(index)]
    for (const [i, r] of order.entries()) await write(r.id, i + 1)
    return true
  }
}

function ownView(idea: Idea): OwnIdeaView {
  return { id: idea.id, title: idea.title, withdrawn: idea.withdrawn }
}

// Group views for ideas the caller has already cleared with ideaAccess.
async function groupViews(ideas: Idea[], db: Db): Promise<GroupIdeaView[]> {
  if (ideas.length === 0) return []
  const ids = ideas.map((i) => i.id)
  const counts = await db<{ idea_id: string; n: number }[]>`
    select idea_id, count(*)::int as n from comments
    where idea_id in ${db(ids)} and deleted_at is null group by idea_id`
  const givers = await db<{ idea_id: string; person_id: string }[]>`
    select idea_id, person_id from idea_givers where idea_id in ${db(ids)} order by created_at, person_id`
  const people = new Map((await Person.getMany([...new Set(givers.map((g) => g.person_id))], db)).map((p) => [p.id, p]))
  return ideas.map((i) => ({
    id: i.id,
    title: i.title,
    recipientId: i.recipientId,
    suggestedBy: i.suggestedBy,
    isOwn: i.isOwn,
    commentCount: counts.find((c) => c.idea_id === i.id)?.n ?? 0,
    decision: i.decision,
    givers: givers.filter((g) => g.idea_id === i.id).flatMap((g) => people.get(g.person_id) ?? []).map(personRef),
    withdrawn: i.withdrawn,
    sunk: i.decision === 'no' || i.withdrawn,
  }))
}
