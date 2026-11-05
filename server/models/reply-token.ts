import { randomBytes } from 'node:crypto'
import { sql, type Db } from '../db.js'

// The secret half of a reply address, reply+<token>@<mail domain>. Lowercase hex, because mail
// systems may change the case of an address. It names one person and one idea, so it never
// proves who is writing: a reply is posted only if its sender matches the person as well.
const newToken = () => randomBytes(20).toString('hex')

export class ReplyToken {
  // The person's live token for this idea, made on first use.
  static async forPerson(personId: string, ideaId: string, tx: Db = sql): Promise<string> {
    const [live] = await tx`
      select token from reply_tokens
      where person_id = ${personId} and idea_id = ${ideaId} and kind = 'idea' and revoked_at is null
      order by created_at, id limit 1`
    if (live) return live.token
    const [row] = await tx`
      insert into reply_tokens (person_id, idea_id, kind, token) values (${personId}, ${ideaId}, 'idea', ${newToken()})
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
