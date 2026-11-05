import { sql, type Db } from '../db.js'

export type ActivityEntry = {
  id: string
  ideaId: string | null
  actorId: string
  kind: string
  details: Record<string, unknown>
  createdAt: Date
}

export class Activity {
  // What happened in an event after `since` and up to and including `until`, oldest first, of the given kinds.
  static async between(eventId: string, kinds: string[], since: Date, until: Date, db: Db = sql): Promise<ActivityEntry[]> {
    const rows = await db`
      select id, idea_id, actor_id, kind, details, created_at from activity_log
      where event_id = ${eventId} and kind in ${db(kinds)} and created_at > ${since} and created_at <= ${until}
      order by created_at, id`
    return rows.map((r) => ({
      id: r.id, ideaId: r.idea_id, actorId: r.actor_id, kind: r.kind, details: r.details, createdAt: r.created_at,
    }))
  }
}
