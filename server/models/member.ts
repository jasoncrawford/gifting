import { sql, type Db } from '../db.js'
import type { IdeaFacts } from '../policy/visibility.js'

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

  // Current participants who have a login: the people a live-update signal can reach.
  static async signalTargets(eventId: string, tx: Db = sql): Promise<{ personId: string; authUserId: string }[]> {
    const rows = await tx<{ person_id: string; auth_user_id: string }[]>`
      select m.person_id, p.auth_user_id from event_members m
      join people p on p.id = m.person_id
      where m.event_id = ${eventId} and m.participates and m.removed_at is null
        and p.auth_user_id is not null`
    return rows.map((r) => ({ personId: r.person_id, authUserId: r.auth_user_id }))
  }

  // The one place that derives secrecy facts from an idea row: the recipient is
  // active while they are still in the event and "gets gifts" is on.
  static async ideaFacts(
    eventId: string,
    idea: { recipientId: string; suggestedBy: string },
    tx: Db = sql,
  ): Promise<IdeaFacts> {
    const recipient = await Member.get(eventId, idea.recipientId, tx)
    return {
      recipientId: idea.recipientId,
      suggestedBy: idea.suggestedBy,
      recipientActive: !!recipient && recipient.getsGifts && recipient.removedAt === null,
    }
  }
}
