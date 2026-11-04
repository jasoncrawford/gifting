import { sql, type Db } from '../db.js'

type Row = {
  event_id: string
  person_id: string
  gets_gifts: boolean
  participates: boolean
  digest_on: boolean
  last_digest_at: Date | null
  removed_at: Date | null
}

export class Member {
  constructor(
    readonly eventId: string,
    readonly personId: string,
    readonly getsGifts: boolean,
    readonly participates: boolean,
    readonly digestOn: boolean,
    readonly lastDigestAt: Date | null,
    readonly removedAt: Date | null,
  ) {}

  static fromRow(r: Row): Member {
    return new Member(r.event_id, r.person_id, r.gets_gifts, r.participates, r.digest_on, r.last_digest_at, r.removed_at)
  }

  get isParticipant(): boolean {
    return this.participates && this.removedAt === null
  }

  static async forEvent(eventId: string, tx: Db = sql): Promise<Member[]> {
    const rows = await tx<Row[]>`select * from event_members where event_id = ${eventId} order by created_at, id`
    return rows.map(Member.fromRow)
  }

  static async get(eventId: string, personId: string, tx: Db = sql): Promise<Member | null> {
    const [row] = await tx<Row[]>`
      select * from event_members where event_id = ${eventId} and person_id = ${personId}`
    return row ? Member.fromRow(row) : null
  }
}
