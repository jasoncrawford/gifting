import { today } from '../../shared/calendar/dates.js'
import { sql, type Db } from '../db.js'
import { closedError } from '../http.js'

type Row = { id: string; event_id: string; date: string; reminded_at: Date | null }

export class Occurrence {
  constructor(
    readonly id: string,
    readonly eventId: string,
    // Calendar date as 'YYYY-MM-DD'; it has no time zone.
    readonly date: string,
    readonly remindedAt: Date | null,
  ) {}

  static fromRow(r: Row): Occurrence {
    return new Occurrence(r.id, r.event_id, r.date, r.reminded_at)
  }

  static async get(id: string, tx: Db = sql): Promise<Occurrence | null> {
    const [row] = await tx<Row[]>`select * from occurrences where id = ${id}`
    return row ? Occurrence.fromRow(row) : null
  }

  static async forEvent(eventId: string, tx: Db = sql): Promise<Occurrence[]> {
    const rows = await tx<Row[]>`select * from occurrences where event_id = ${eventId} order by date`
    return rows.map(Occurrence.fromRow)
  }

  static async create(eventId: string, date: string, tx: Db = sql): Promise<Occurrence> {
    const [row] = await tx<Row[]>`insert into occurrences (event_id, date) values (${eventId}, ${date}) returning *`
    return Occurrence.fromRow(row)
  }

  // The next occurrence on or after today; once they have all passed, the last one.
  // `all` is in date order.
  static current(all: Occurrence[], today: string): Occurrence | null {
    return all.find((o) => o.date >= today) ?? all[all.length - 1] ?? null
  }

  // Past occurrences are read-only: the day after the date, it has rolled over.
  isPast(now: Date): boolean {
    return Occurrence.isPastDate(this.date, now)
  }

  static isPastDate(date: string, now: Date): boolean {
    return date < today(now)
  }

  // Throws the 409 for a write to a finished occasion. Call it once the viewer's access is settled.
  static requireOpen(date: string, now: Date): void {
    if (Occurrence.isPastDate(date, now)) throw closedError()
  }

  // The next occurrence of a recurring event. Null if one on that date already exists, so rolling
  // over twice, or at the same moment, makes one. `at` is when it was made, for the reminder rule.
  static async createNext(eventId: string, date: string, at: Date, tx: Db): Promise<Occurrence | null> {
    const [row] = await tx<Row[]>`
      insert into occurrences (event_id, date, created_at, updated_at) values (${eventId}, ${date}, ${at}, ${at})
      on conflict (event_id, date) do nothing returning *`
    return row ? Occurrence.fromRow(row) : null
  }

  // Occurrences of live events due a reminder: not yet reminded, dated from `from` to `to`, and
  // made early enough, which is on or before the day `lead` days ahead of the date, New York time,
  // and not one of `exclude`.
  static async dueReminders(
    q: { from: string; to: string; lead: number; limit: number; eventIds?: string[]; exclude?: string[] },
    tx: Db = sql,
  ): Promise<Occurrence[]> {
    const rows = await tx<Row[]>`
      select o.* from occurrences o join events e on e.id = o.event_id and e.deleted_at is null
      where o.reminded_at is null and o.date >= ${q.from} and o.date <= ${q.to}
        and (o.created_at at time zone 'America/New_York')::date <= o.date - ${q.lead}::int
        and (${q.eventIds ?? null}::uuid[] is null or o.event_id = any(${q.eventIds ?? null}::uuid[]))
        and not (o.id = any(${q.exclude ?? []}::uuid[]))
      order by o.date, o.id limit ${q.limit}`
    return rows.map(Occurrence.fromRow)
  }

  // Takes the reminder for this occurrence, once: false if someone else already has.
  async markReminded(at: Date, tx: Db): Promise<boolean> {
    const rows = await tx`
      update occurrences set reminded_at = ${at}, updated_at = ${at}
      where id = ${this.id} and reminded_at is null returning id`
    return rows.length > 0
  }

  async setDate(date: string, at: Date, tx: Db = sql): Promise<void> {
    await tx`update occurrences set date = ${date}, updated_at = ${at} where id = ${this.id}`
  }
}
