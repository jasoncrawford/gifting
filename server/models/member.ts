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

  // Adds the person, or brings back one who was removed. Null if they are already on the list.
  static async join(
    eventId: string,
    personId: string,
    toggles: { getsGifts: boolean; participates: boolean },
    at: Date,
    tx: Db = sql,
  ): Promise<Member | null> {
    const [row] = await tx<Row[]>`
      insert into event_members (event_id, person_id, gets_gifts, participates, created_at)
      values (${eventId}, ${personId}, ${toggles.getsGifts}, ${toggles.participates}, clock_timestamp())
      on conflict (event_id, person_id) do update set
        gets_gifts = excluded.gets_gifts, participates = excluded.participates,
        removed_at = null, updated_at = ${at}
      where event_members.removed_at is not null
      returning *`
    return row ? Member.fromRow(row) : null
  }

  async update(
    fields: { getsGifts?: boolean; participates?: boolean; digestOn?: boolean },
    at: Date,
    tx: Db = sql,
  ): Promise<void> {
    const columns: Record<string, unknown> = {
      gets_gifts: fields.getsGifts,
      participates: fields.participates,
      digest_on: fields.digestOn,
    }
    const set: Record<string, unknown> = { updated_at: at }
    for (const [k, v] of Object.entries(columns)) if (v !== undefined) set[k] = v
    await tx`update event_members set ${tx(set as Record<string, never>)}
             where event_id = ${this.eventId} and person_id = ${this.personId}`
  }

  async remove(at: Date, tx: Db = sql): Promise<void> {
    await tx`update event_members set removed_at = ${at}, updated_at = ${at}
             where event_id = ${this.eventId} and person_id = ${this.personId}`
  }

  // The earliest-added current participant other than `exceptPersonId`: who takes over
  // an event when its creator goes.
  static async heir(eventId: string, exceptPersonId: string, tx: Db = sql): Promise<string | null> {
    const [row] = await tx`
      select person_id from event_members
      where event_id = ${eventId} and person_id <> ${exceptPersonId} and participates and removed_at is null
      order by created_at, id limit 1`
    return row ? (row.person_id as string) : null
  }

  // People currently on the list, in the order they were added.
  static async current(eventId: string, tx: Db = sql): Promise<Member[]> {
    return (await Member.forEvent(eventId, tx)).filter((m) => m.removedAt === null)
  }

  static async get(eventId: string, personId: string, tx: Db = sql): Promise<Member | null> {
    const [row] = await tx<Row[]>`
      select * from event_members where event_id = ${eventId} and person_id = ${personId}`
    return row ? Member.fromRow(row) : null
  }

  // Live events the person currently takes part in.
  static async liveEventIdsOf(personId: string, tx: Db = sql): Promise<string[]> {
    const rows = await tx<{ event_id: string }[]>`
      select m.event_id from event_members m join events e on e.id = m.event_id
      where m.person_id = ${personId} and m.participates and m.removed_at is null and e.deleted_at is null`
    return rows.map((r) => r.event_id)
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
  static factsFrom(recipient: Member | null | undefined, idea: { recipientId: string; suggestedBy: string }): IdeaFacts {
    return {
      recipientId: idea.recipientId,
      suggestedBy: idea.suggestedBy,
      recipientActive: !!recipient && recipient.getsGifts && recipient.removedAt === null,
    }
  }

  static async ideaFacts(
    eventId: string,
    idea: { recipientId: string; suggestedBy: string },
    tx: Db = sql,
  ): Promise<IdeaFacts> {
    return Member.factsFrom(await Member.get(eventId, idea.recipientId, tx), idea)
  }
}
