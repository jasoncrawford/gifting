import { randomBytes } from 'node:crypto'
import { sql, type Db } from '../db.js'

// The secret half of a reply address, reply+<token>@<mail domain>. Lowercase hex, because mail
// systems may change the case of an address. It names one person and one idea, so it never
// proves who is writing: a reply is posted only if its sender matches the person as well.
const newToken = () => randomBytes(20).toString('hex')

export type ReplyTokenRow = {
  id: string
  personId: string
  // Null for a digest token, and for an idea token once its idea is deleted.
  ideaId: string | null
  // Kept after the idea is deleted, to tell who may hear about that. Null for a digest token.
  eventId: string | null
  kind: 'idea' | 'digest'
  revokedAt: Date | null
}

export class ReplyToken {
  // The token's row, or null if no such token was ever issued.
  static async find(token: string, tx: Db = sql): Promise<ReplyTokenRow | null> {
    const [row] = await tx`select id, person_id, idea_id, event_id, kind, revoked_at from reply_tokens where token = ${token}`
    return row ? { id: row.id, personId: row.person_id, ideaId: row.idea_id, eventId: row.event_id, kind: row.kind, revokedAt: row.revoked_at } : null
  }

  // The person's live token for this idea, made on first use.
  static async forPerson(personId: string, ideaId: string, tx: Db = sql): Promise<string> {
    const [live] = await tx`
      select token from reply_tokens
      where person_id = ${personId} and idea_id = ${ideaId} and kind = 'idea' and revoked_at is null
      order by created_at, id limit 1`
    if (live) return live.token
    const [row] = await tx`
      insert into reply_tokens (person_id, idea_id, event_id, kind, token)
      values (${personId}, ${ideaId}, (select o.event_id from ideas i join occurrences o on o.id = i.occurrence_id where i.id = ${ideaId}), 'idea', ${newToken()})
      returning token`
    return row.token
  }

  // A token for a digest reply, which answers with a note on how to use the digest's links. It
  // names no idea, and the schema keeps no event on it, so there is one per person.
  static async forDigest(personId: string, tx: Db = sql): Promise<string> {
    const [live] = await tx`
      select token from reply_tokens
      where person_id = ${personId} and kind = 'digest' and revoked_at is null
      order by created_at, id limit 1`
    if (live) return live.token
    const [row] = await tx`
      insert into reply_tokens (person_id, kind, token) values (${personId}, 'digest', ${newToken()})
      returning token`
    return row.token
  }
}
