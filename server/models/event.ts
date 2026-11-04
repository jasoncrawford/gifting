import { sql, type Db } from '../db.js'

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
}
