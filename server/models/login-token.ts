import { createHash, randomBytes } from 'node:crypto'
import { sql, type Db } from '../db.js'
import { env } from '../env.js'

export const EMAIL_LINK_DAYS = 30
export const SENSITIVE_MINUTES = 15

type Purpose = 'email_link' | 'sensitive' | 'email_change'
type Row = {
  id: string
  person_id: string
  purpose: Purpose
  next: string
  new_email: string | null
  expires_at: Date
  used_at: Date | null
  sent_to: string | null
}

export const hash = (token: string) => createHash('sha256').update(token).digest('hex')

const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\\]/
const stays = (path: string) => !BAD_CHARS.test(path) && /^\/(?!\/)/.test(path)

// Only same-site paths. Control characters and backslashes (which browsers drop or
// read as slashes), a double leading slash, and anything that decodes into those
// all become "/", with no error, so a hostile value reveals nothing either.
export function safeNext(next: unknown): string {
  if (typeof next !== 'string' || next.length > 500) return '/'
  let seen = next
  for (let i = 0; i < 4; i++) {
    if (!stays(seen)) return '/'
    let decoded: string
    try {
      decoded = decodeURIComponent(seen)
    } catch {
      return '/'
    }
    if (decoded === seen) break
    seen = decoded
  }
  try {
    // Dot segments are resolved by the browser: "/.//evil.com" becomes "//evil.com".
    // Whatever it normalizes to must still be one leading slash on this origin.
    const url = new URL(next, env.APP_URL)
    return url.origin === new URL(env.APP_URL).origin && /^\/(?!\/)/.test(url.pathname) ? next : '/'
  } catch {
    return '/'
  }
}

export class LoginToken {
  constructor(
    readonly id: string,
    readonly personId: string,
    readonly purpose: Purpose,
    readonly next: string,
    readonly newEmail: string | null,
    readonly expiresAt: Date,
    readonly usedAt: Date | null,
    readonly sentTo: string | null,
  ) {}

  static fromRow(r: Row): LoginToken {
    return new LoginToken(r.id, r.person_id, r.purpose, r.next, r.new_email, r.expires_at, r.used_at, r.sent_to)
  }

  // Returns the raw token; only its hash is stored.
  static async create(
    input: { personId: string; purpose: Purpose; next: string; now: Date; sentTo: string; newEmail?: string; requestedFrom?: string },
    tx: Db = sql,
  ): Promise<string> {
    const token = randomBytes(32).toString('base64url')
    const ms = input.purpose === 'email_link' ? EMAIL_LINK_DAYS * 24 * 3_600_000 : SENSITIVE_MINUTES * 60_000
    await tx`
      insert into login_tokens (person_id, token_hash, purpose, next, new_email, sent_to, requested_from, expires_at)
      values (${input.personId}, ${hash(token)}, ${input.purpose}, ${safeNext(input.next)}, ${input.newEmail ?? null},
              ${input.sentTo.toLowerCase()}, ${input.requestedFrom?.toLowerCase() ?? null},
              ${new Date(input.now.getTime() + ms)})`
    return token
  }

  static async find(token: string, purpose: Purpose, tx: Db = sql): Promise<LoginToken | null> {
    const [row] = await tx<Row[]>`
      select * from login_tokens where token_hash = ${hash(token)} and purpose = ${purpose}`
    return row ? LoginToken.fromRow(row) : null
  }

  isExpired(now: Date): boolean {
    return this.expiresAt.getTime() <= now.getTime()
  }

  // Spends a sensitive token, once, for its owner, while they still have the address it was mailed
  // to. The update is the check, so concurrent attempts can't both succeed. Inside a transaction, a
  // later failure rolls the spend back.
  static async consumeSensitive(token: string, personId: string, now: Date, tx: Db): Promise<boolean> {
    const rows = await tx`
      update login_tokens t set used_at = ${now}, updated_at = ${now}
      from people p
      where t.token_hash = ${hash(token)} and t.purpose = 'sensitive' and t.person_id = ${personId}
        and t.used_at is null and t.expires_at > ${now}
        and p.id = t.person_id and lower(p.email) = t.sent_to
      returning t.id`
    return rows.length === 1
  }

  // Spends an email-change token, once. Whoever holds it read the new address. The person must still
  // have the address they asked from.
  static async consumeEmailChange(
    token: string,
    now: Date,
    tx: Db,
  ): Promise<{ personId: string; newEmail: string } | null> {
    const [row] = await tx`
      update login_tokens t set used_at = ${now}, updated_at = ${now}
      from people p
      where t.token_hash = ${hash(token)} and t.purpose = 'email_change'
        and t.used_at is null and t.expires_at > ${now}
        and p.id = t.person_id and lower(p.email) = t.requested_from
      returning t.person_id, t.new_email`
    return row ? { personId: row.person_id, newEmail: row.new_email } : null
  }

  // Ends every link the person still holds. An email change does this so links
  // sent to the old address stop working.
  static async expireOpen(personId: string, now: Date, tx: Db): Promise<void> {
    await tx`
      update login_tokens set expires_at = ${now}, updated_at = ${now}
      where person_id = ${personId} and used_at is null and expires_at > ${now}`
  }
}
