import { sql, type Db } from '../db.js'
import { canDelete, canRename, ideaAccess, type IdeaFacts } from '../policy/visibility.js'
import { Event } from './event.js'
import { Member } from './member.js'
import { Occurrence } from './occurrence.js'
import { isUuid } from '../http.js'
import { Person, personRef, type PersonRef } from './person.js'
import { Subscription } from './subscription.js'

export type GroupIdeaView = {
  id: string
  title: string
  recipientId: string
  suggestedBy: string
  isOwn: boolean
  commentCount: number
  // The thread's first comment, shown under the title in lists: ideas have no description, so it
  // is usually where the details or a link went. Photos only show as a count.
  firstComment: { author: PersonRef; body: string; photos: number } | null
  decision: 'considering' | 'yes' | 'no'
  givers: PersonRef[]
  withdrawn: boolean
  sunk: boolean
  // What this viewer may do to it, so the page offers only controls that can work.
  canDelete: boolean
  canRename: boolean
}
// What a recipient sees of their own idea. No other fields, ever.
export type OwnIdeaView = { id: string; title: string; withdrawn: boolean }
export type EventView = {
  wishList: OwnIdeaView[] | null
  recipients: { person: PersonRef; ideas: GroupIdeaView[] }[]
}
// What the page around an idea needs: nothing here is hidden from the recipient of an own idea.
export type IdeaContext = {
  eventId: string
  eventTitle: string
  occurrenceId: string
  recipient: PersonRef
  suggestedBy: PersonRef
}
export type VisibleIdea =
  | { access: 'group'; idea: GroupIdeaView; context: IdeaContext }
  | { access: 'own'; idea: OwnIdeaView; context: IdeaContext }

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

type ResolveRow = {
  occurrence_date: string
  event_deleted_at: Date | null
  viewer_participates: boolean | null
  viewer_removed_at: Date | null
  viewer_member: string | null
  recipient_member: string | null
  recipient_gets_gifts: boolean | null
  recipient_removed_at: Date | null
}

const MIN_GAP = 1e-9
const SUBJECT_MAX = 149
export const TITLE_MAX = 200

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

export type Decision = 'considering' | 'yes' | 'no'
// Which page made a choice, and that page's count of the choices it has made.
export type DecisionOrder = { page: string; seq: number }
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
    if (!isUuid(id)) return null
    const [row] = await db<Row[]>`
      select i.*, o.event_id from ideas i join occurrences o on o.id = i.occurrence_id where i.id = ${id}`
    return row ? Idea.fromRow(row) : null
  }

  // The idea this person already added from this draft, if any.
  static async byToken(suggestedBy: string, clientToken: string, db: Db = sql): Promise<Idea | null> {
    const [row] = await db<Row[]>`
      select i.*, o.event_id from ideas i join occurrences o on o.id = i.occurrence_id
      where i.suggested_by = ${suggestedBy} and i.client_token = ${clientToken}`
    return row ? Idea.fromRow(row) : null
  }

  // The ideas that still exist among `ids`, with their occurrence's date. For a digest, which
  // does its own policy checks on each; nothing here decides who may see what.
  static async existing(ids: string[], db: Db = sql): Promise<{ idea: Idea; occurrenceDate: string }[]> {
    const valid = ids.filter(isUuid)
    if (valid.length === 0) return []
    const rows = await db<(Row & { occurrence_date: string })[]>`
      select i.*, o.event_id, o.date as occurrence_date
      from ideas i join occurrences o on o.id = i.occurrence_id where i.id in ${db(valid)}`
    return rows.map((r) => ({ idea: Idea.fromRow(r), occurrenceDate: r.occurrence_date }))
  }

  // The one path to a single idea for a viewer. Null covers every way it can be out of reach:
  // no such idea, a deleted event, a viewer who isn't a current participant, and an idea the
  // secrecy policy hides from them. Callers can't tell these apart, and neither can the viewer:
  // every well-formed id costs exactly one statement.
  static async resolve(
    viewer: Person,
    id: string,
    db: Db = sql,
  ): Promise<{ idea: Idea; facts: IdeaFacts; access: 'group' | 'own'; occurrenceDate: string } | null> {
    if (!isUuid(id)) return null
    const [row] = await db<(Row & ResolveRow)[]>`
      select i.*, o.event_id, o.date as occurrence_date, e.deleted_at as event_deleted_at,
             v.participates as viewer_participates, v.removed_at as viewer_removed_at,
             v.person_id as viewer_member, r.person_id as recipient_member,
             r.gets_gifts as recipient_gets_gifts, r.removed_at as recipient_removed_at
      from ideas i
      join occurrences o on o.id = i.occurrence_id
      join events e on e.id = o.event_id
      left join event_members v on v.event_id = o.event_id and v.person_id = ${viewer.id}
      left join event_members r on r.event_id = o.event_id and r.person_id = i.recipient_id
      where i.id = ${id}`
    if (!row || row.event_deleted_at !== null) return null
    if (row.viewer_member === null || !row.viewer_participates || row.viewer_removed_at !== null) return null
    const recipient =
      row.recipient_member === null
        ? null
        : new Member(row.event_id, row.recipient_id, row.recipient_gets_gifts!, true, false, null, row.recipient_removed_at)
    const idea = Idea.fromRow(row)
    const facts = Member.factsFrom(recipient, idea)
    const access = ideaAccess(viewer.id, facts)
    return access === 'none' ? null : { idea, facts, access, occurrenceDate: row.occurrence_date }
  }

  static async visible(viewer: Person, id: string, db: Db = sql): Promise<VisibleIdea | null> {
    const found = await Idea.resolve(viewer, id, db)
    if (!found) return null
    const { idea } = found
    const event = await Event.getLive(idea.eventId, db)
    const people = new Map((await Person.getMany([...new Set([idea.recipientId, idea.suggestedBy])], db)).map((p) => [p.id, p]))
    const recipient = people.get(idea.recipientId)
    const suggester = people.get(idea.suggestedBy)
    if (!event || !recipient || !suggester) return null
    const context: IdeaContext = {
      eventId: event.id,
      eventTitle: event.title,
      occurrenceId: idea.occurrenceId,
      recipient: personRef(recipient),
      suggestedBy: personRef(suggester),
    }
    if (found.access === 'own') return { access: 'own', idea: ownView(idea), context }
    const may = (): Powers => ({ delete: canDelete(viewer.id, found.facts, event.creatorId), rename: canRename(viewer.id, found.facts) })
    return { access: 'group', idea: (await groupViews([idea], db, may))[0], context }
  }

  // The event page for one viewer, or null for anyone who may not see the event: their wish list if they get gifts, and a card for each other
  // active recipient. Everything is filtered through ideaAccess, and the order depends only on
  // what the viewer may see, so hidden activity can't change a byte of it.
  static async eventView(viewer: Person, occurrenceId: string, db: Db = sql): Promise<EventView | null> {
    if (!isUuid(occurrenceId)) return null
    const occurrence = await Occurrence.get(occurrenceId, db)
    const event = occurrence ? await Event.getLive(occurrence.eventId, db) : null
    if (!occurrence || !event) return null
    const members = await Member.current(occurrence.eventId, db)
    const byPerson = new Map(members.map((m) => [m.personId, m]))
    if (!byPerson.get(viewer.id)?.isParticipant) return null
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
    const may = (idea: Idea): Powers => {
      const facts = Member.factsFrom(byPerson.get(idea.recipientId), idea)
      return { delete: canDelete(viewer.id, facts, event.creatorId), rename: canRename(viewer.id, facts) }
    }
    const views = new Map((await groupViews([...group.values()].flat(), db, may)).map((v) => [v.id, v]))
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

  // Line breaks and other control characters become single spaces, and the ends are trimmed.
  static cleanLine(value: string): string {
    return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()
  }

  // "Gift idea for Priya: Wool scarf", capped (in code points) so the subject stays under 150.
  static subjectFor(recipientName: string, title: string): string {
    const chars = [...`Gift idea for ${Idea.cleanLine(recipientName)}: ${title}`]
    return chars.length <= SUBJECT_MAX ? chars.join('') : `${chars.slice(0, SUBJECT_MAX - 1).join('').trimEnd()}…`
  }

  // Adds an idea at the end of the recipient's group list, and of their own list if it is theirs.
  static async create(
    // `recipientLabel` is what the event calls the recipient, for the email subject.
    // `clientToken` is the browser's, once per draft, so a draft sent twice makes one idea.
    input: { occurrenceId: string; recipient: Person; recipientLabel: string; suggestedBy: string; title: string; clientToken?: string },
    at: Date,
    tx: Db,
  ): Promise<Idea> {
    const { occurrenceId, recipient, recipientLabel, suggestedBy, title } = input
    const isOwn = recipient.id === suggestedBy
    await Idea.lock(tx, occurrenceId, recipient.id)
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
                         group_position, recipient_position, client_token, created_at, updated_at)
      values (${occurrenceId}, ${recipient.id}, ${suggestedBy}, ${title}, ${Idea.subjectFor(recipientLabel, title)},
              ${last + 1}, ${recipientPosition}, ${input.clientToken ?? null}, ${at}, ${at})
      returning *, (select event_id from occurrences where id = ${occurrenceId}) as event_id`
    return Idea.fromRow(row)
  }

  async rename(title: string, at: Date, tx: Db): Promise<void> {
    await tx`update ideas set title = ${title}, updated_at = ${at} where id = ${this.id}`
  }

  // Everything the group may have said it will give, as stored. Callers decide who still counts.
  async giverIds(tx: Db = sql): Promise<string[]> {
    const rows = await tx<{ person_id: string }[]>`
      select person_id from idea_givers where idea_id = ${this.id} order by created_at, person_id`
    return rows.map((r) => r.person_id)
  }

  // Which of `personIds` are current participants who may see the idea (so never its recipient).
  async validGivers(personIds: string[], facts: IdeaFacts, tx: Db): Promise<string[]> {
    if (personIds.length === 0) return []
    const rows = await tx<{ person_id: string }[]>`
      select person_id from event_members
      where event_id = ${this.eventId} and person_id in ${tx(personIds)} and participates and removed_at is null`
    return rows.map((r) => r.person_id).filter((id) => ideaAccess(id, facts) === 'group')
  }

  // Last write wins, except over a later choice from the same page: a page sends its last choice again
  // as it goes away, and an older request of its own can arrive after that. The idea's lock is taken
  // first, so concurrent decisions queue up. Givers are replaced; anything but yes leaves none.
  // 'gone' if the idea was deleted in the meantime; 'stale' if the choice was ignored.
  async decide(
    decision: Decision,
    giverIds: string[],
    by: string,
    at: Date,
    tx: Db,
    order: DecisionOrder | null = null,
  ): Promise<'decided' | 'stale' | 'gone'> {
    const [row] = await tx<{ decision_page: string | null; decision_seq: number | null }[]>`
      select decision_page, decision_seq from ideas where id = ${this.id} for update`
    if (!row) return 'gone'
    if (order && row.decision_page === order.page && row.decision_seq! >= order.seq) return 'stale'
    await tx`
      update ideas set decision = ${decision}, decided_by = ${by}, decided_at = ${at}, updated_at = ${at},
        decision_page = ${order?.page ?? null}, decision_seq = ${order?.seq ?? null}
      where id = ${this.id}`
    await tx`delete from idea_givers where idea_id = ${this.id}`
    for (const personId of giverIds) {
      await tx`insert into idea_givers (idea_id, person_id, created_at) values (${this.id}, ${personId}, ${at})`
    }
    return 'decided'
  }

  // Returns false when it was already in that state, so callers can treat it as a no-op.
  async setWithdrawn(withdrawn: boolean, at: Date, tx: Db): Promise<boolean> {
    const rows = await tx`
      update ideas set withdrawn_at = ${withdrawn ? at : null}, updated_at = ${at}
      where id = ${this.id} and (withdrawn_at is null) = ${withdrawn}
      returning id`
    return rows.length > 0
  }

  // Storage paths of the photos under this idea's comments, for removal after the delete commits.
  async photoPaths(tx: Db): Promise<string[]> {
    const rows = await tx<{ storage_path: string }[]>`
      select ci.storage_path from comment_images ci join comments c on c.id = ci.comment_id
      where c.idea_id = ${this.id}`
    return rows.map((r) => r.storage_path)
  }

  // Deletes the idea; comments, photos, givers, subscriptions and its activity go with it by cascade.
  // Returns false if someone else deleted it first.
  async remove(tx: Db): Promise<boolean> {
    const rows = await tx`delete from ideas where id = ${this.id} returning id`
    return rows.length > 0
  }

  // Subscribers plus current-participant givers, once each. The recipient is never included, and
  // when the recipient is inactive nobody is, since the idea is hidden then.
  async noticeAudience(excludeIds: string[], tx: Db): Promise<Person[]> {
    const subscribers = await Subscription.audienceFor(this, excludeIds, tx)
    const facts = await Member.ideaFacts(this.eventId, this, tx)
    const givers = await this.validGivers(await this.giverIds(tx), facts, tx)
    const have = new Set([...excludeIds, ...subscribers.map((p) => p.id)])
    const extra = (await Person.getMany(givers.filter((id) => !have.has(id)), tx))
    return [...subscribers, ...extra]
  }

  // One lock for both of a recipient's lists in an occurrence, so moves and additions there run
  // one after the other, and no two of them can wait on each other.
  private static async lock(tx: Db, occurrenceId: string, recipientId: string): Promise<void> {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`ideas:${occurrenceId}:${recipientId}`}, 0))`
  }

  // Puts the idea just before `beforeId` or just after `afterId`, in the group list (group_position)
  // or the recipient's own list (recipient_position). Returns false if a neighbor isn't in that list.
  // A move that would leave a gap under 1e-9 renumbers the whole list in the same transaction.
  async move(list: MoveList, to: Neighbors, at: Date, tx: Db): Promise<boolean> {
    if (to.beforeId === undefined && to.afterId === undefined) return false
    await Idea.lock(tx, this.occurrenceId, this.recipientId)
    const rows =
      list === 'group'
        ? await tx<{ id: string; pos: number }[]>`
            select id, group_position as pos from ideas
            where occurrence_id = ${this.occurrenceId} and recipient_id = ${this.recipientId}
            order by group_position, id`
        : await tx<{ id: string; pos: number }[]>`
            select id, recipient_position as pos from ideas
            where occurrence_id = ${this.occurrenceId} and recipient_id = ${this.recipientId}
              and suggested_by = recipient_id and recipient_position is not null
            order by recipient_position, id`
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
type Powers = { delete: boolean; rename: boolean }

async function groupViews(ideas: Idea[], db: Db, may: (idea: Idea) => Powers): Promise<GroupIdeaView[]> {
  if (ideas.length === 0) return []
  const ids = ideas.map((i) => i.id)
  const counts = await db<{ idea_id: string; n: number }[]>`
    select idea_id, count(*)::int as n from comments
    where idea_id in ${db(ids)} and deleted_at is null group by idea_id`
  const firsts = await db<{ idea_id: string; author_id: string; body: string; photos: number }[]>`
    select distinct on (c.idea_id) c.idea_id, c.author_id, c.body,
      (select count(*)::int from comment_images ci where ci.comment_id = c.id) as photos
    from comments c
    where c.idea_id in ${db(ids)} and c.deleted_at is null
    order by c.idea_id, c.created_at, c.id`
  const givers = await db<{ idea_id: string; person_id: string }[]>`
    select idea_id, person_id from idea_givers where idea_id in ${db(ids)} order by created_at, person_id`
  const people = new Map(
    (await Person.getMany([...new Set([...givers.map((g) => g.person_id), ...firsts.map((f) => f.author_id)])], db)).map((p) => [p.id, p]),
  )
  const firstOf = (id: string): GroupIdeaView['firstComment'] => {
    const f = firsts.find((c) => c.idea_id === id)
    const author = f && people.get(f.author_id)
    return f && author ? { author: personRef(author), body: f.body, photos: f.photos } : null
  }
  return ideas.map((i) => ({
    id: i.id,
    title: i.title,
    recipientId: i.recipientId,
    suggestedBy: i.suggestedBy,
    isOwn: i.isOwn,
    commentCount: counts.find((c) => c.idea_id === i.id)?.n ?? 0,
    firstComment: firstOf(i.id),
    decision: i.decision,
    givers: givers.filter((g) => g.idea_id === i.id).flatMap((g) => people.get(g.person_id) ?? []).map(personRef),
    withdrawn: i.withdrawn,
    sunk: i.decision === 'no' || i.withdrawn,
    canDelete: may(i).delete,
    canRename: may(i).rename,
  }))
}
