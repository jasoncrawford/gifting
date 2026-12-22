import type postgres from 'postgres'
import { sql, type Db } from '../db.js'
import { Person } from './person.js'
import type { Recurrence } from '../../shared/calendar/dates.js'

type Row = {
  id: string
  creator_id: string
  title: string
  kind: string
  image: string | null
  recurrence: unknown
  deleted_at: Date | null
}

export class Event {
  constructor(
    readonly id: string,
    readonly creatorId: string,
    readonly title: string,
    readonly kind: string,
    readonly image: string | null,
    readonly recurrence: unknown,
    readonly deletedAt: Date | null,
  ) {}

  static fromRow(r: Row): Event {
    return new Event(r.id, r.creator_id, r.title, r.kind, r.image, r.recurrence, r.deleted_at)
  }

  static async get(id: string, tx: Db = sql): Promise<Event | null> {
    const [row] = await tx<Row[]>`select * from events where id = ${id}`
    return row ? Event.fromRow(row) : null
  }

  // Soft-deleted events are nonexistent everywhere, so routes use this, not get.
  static async getLive(id: string, tx: Db = sql): Promise<Event | null> {
    const event = await Event.get(id, tx)
    return event && event.deletedAt === null ? event : null
  }

  static async create(
    // `clientToken` is the browser's, once per draft, so a draft sent twice makes one event.
    input: { creatorId: string; title: string; kind: string; recurrence: Recurrence; clientToken?: string },
    tx: Db = sql,
  ): Promise<Event> {
    const [row] = await tx<Row[]>`
      insert into events (creator_id, title, kind, recurrence, client_token)
      values (${input.creatorId}, ${input.title}, ${input.kind}, ${tx.json(input.recurrence as postgres.JSONValue)}, ${input.clientToken ?? null})
      returning *`
    return Event.fromRow(row)
  }

  // The event this person already made from this draft, if any, deleted or not.
  static async byToken(creatorId: string, clientToken: string, tx: Db = sql): Promise<Event | null> {
    const [row] = await tx<Row[]>`select * from events where creator_id = ${creatorId} and client_token = ${clientToken}`
    return row ? Event.fromRow(row) : null
  }

  async update(fields: { title?: string; recurrence?: Recurrence }, at: Date, tx: Db = sql): Promise<void> {
    const set: Record<string, unknown> = { updated_at: at }
    if (fields.title !== undefined) set.title = fields.title
    if (fields.recurrence !== undefined) set.recurrence = tx.json(fields.recurrence as postgres.JSONValue)
    await tx`update events set ${tx(set as Record<string, never>)} where id = ${this.id}`
  }

  async setCreator(personId: string, at: Date, tx: Db = sql): Promise<void> {
    await tx`update events set creator_id = ${personId}, updated_at = ${at} where id = ${this.id}`
  }

  async softDelete(at: Date, tx: Db = sql): Promise<void> {
    await tx`update events set deleted_at = ${at}, updated_at = ${at} where id = ${this.id}`
  }

  // A birthday is pictured by its recipient's photo, worked out when read, so it follows
  // the photo and the list of recipients. Only a birthday with exactly one person getting
  // gifts has one. Returns the photo address by event id.
  static async birthdayImages(eventIds: string[], tx: Db = sql): Promise<Map<string, string>> {
    if (eventIds.length === 0) return new Map()
    const rows = await tx`
      select e.id as event_id, min(m.person_id::text) as person_id
      from events e
      join event_members m on m.event_id = e.id and m.gets_gifts and m.removed_at is null
      where e.id in ${tx(eventIds)} and e.kind = 'birthday'
      group by e.id
      having count(*) = 1`
    const people = new Map((await Person.getMany(rows.map((r) => r.person_id as string), tx)).map((p) => [p.id, p]))
    const images = new Map<string, string>()
    for (const r of rows) {
      const url = people.get(r.person_id as string)?.photoUrl
      if (url) images.set(r.event_id as string, url)
    }
    return images
  }

  // Live events with a repeating rule whose latest occurrence is before `today`, after `afterId`
  // in id order: the ones due the next occurrence.
  static async dueRollover(
    q: { today: string; afterId: string; limit: number; eventIds?: string[] },
    tx: Db = sql,
  ): Promise<{ event: Event; lastDate: string }[]> {
    const rows = await tx<(Row & { last_date: string })[]>`
      select e.*, max(o.date) as last_date from events e join occurrences o on o.event_id = e.id
      where e.deleted_at is null and e.recurrence->>'type' <> 'none' and e.id > ${q.afterId}::uuid
        and (${q.eventIds ?? null}::uuid[] is null or e.id = any(${q.eventIds ?? null}::uuid[]))
      group by e.id having max(o.date) < ${q.today}
      order by e.id limit ${q.limit}`
    return rows.map((r) => ({ event: Event.fromRow(r), lastDate: r.last_date }))
  }

  // Kinds of the person's live events, for leaving out occasions they already have.
  static async kindsFor(personId: string, tx: Db = sql): Promise<string[]> {
    const rows = await tx`
      select distinct e.kind from events e
      join event_members m on m.event_id = e.id and m.person_id = ${personId}
        and m.participates and m.removed_at is null
      where e.deleted_at is null`
    return rows.map((r) => r.kind as string)
  }

  // One row per upcoming event (its next occurrence on or after today), or one per
  // past occurrence. Only events the person currently participates in, oldest date first.
  static async listFor(
    personId: string,
    scope: 'upcoming' | 'past',
    today: string,
    tx: Db = sql,
  ): Promise<EventListRow[]> {
    const rows =
      scope === 'upcoming'
        ? await tx`
            select * from (
              select distinct on (e.id) e.id, e.title, e.kind, e.image, m.digest_on, o.id as occurrence_id, o.date
              from events e
              join event_members m on m.event_id = e.id and m.person_id = ${personId}
                and m.participates and m.removed_at is null
              join occurrences o on o.event_id = e.id and o.date >= ${today}
              where e.deleted_at is null
              order by e.id, o.date) upcoming
            order by date, title, id`
        : await tx`
            select e.id, e.title, e.kind, e.image, m.digest_on, o.id as occurrence_id, o.date
            from events e
            join event_members m on m.event_id = e.id and m.person_id = ${personId}
              and m.participates and m.removed_at is null
            join occurrences o on o.event_id = e.id and o.date < ${today}
            where e.deleted_at is null
            order by o.date desc, e.title, o.id`
    return rows.map((r) => ({
      id: r.id, title: r.title, kind: r.kind, image: r.image, digestOn: r.digest_on, occurrenceId: r.occurrence_id, date: r.date,
    }))
  }
}

export type EventListRow = {
  id: string
  title: string
  kind: string
  image: string | null
  // The viewer's own digest setting for this event.
  digestOn: boolean
  occurrenceId: string
  date: string
}
