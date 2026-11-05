import { today } from '../../shared/calendar/dates.js'
import { sql, type Db } from '../db.js'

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
    return this.date < today(now)
  }

  async setDate(date: string, at: Date, tx: Db = sql): Promise<void> {
    await tx`update occurrences set date = ${date}, updated_at = ${at} where id = ${this.id}`
  }
}
