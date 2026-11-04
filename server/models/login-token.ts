import { createHash, randomBytes } from 'node:crypto'
import { sql, type Db } from '../db.js'

export const EMAIL_LINK_DAYS = 30
export const SENSITIVE_MINUTES = 15

type Purpose = 'email_link' | 'sensitive'
type Row = {
  id: string
  person_id: string
  purpose: Purpose
  next: string
  expires_at: Date
  used_at: Date | null
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex')

// Only open, same-site paths: a link can't send someone to another site.
export function safeNext(next: unknown): string {
  return typeof next === 'string' && /^\/(?![/\\])/.test(next) && next.length <= 500 ? next : '/'
}

export class LoginToken {
  constructor(
    readonly id: string,
    readonly personId: string,
    readonly purpose: Purpose,
    readonly next: string,
    readonly expiresAt: Date,
    readonly usedAt: Date | null,
  ) {}

  static fromRow(r: Row): LoginToken {
    return new LoginToken(r.id, r.person_id, r.purpose, r.next, r.expires_at, r.used_at)
  }

  // Returns the raw token; only its hash is stored.
  static async create(
    input: { personId: string; purpose: Purpose; next: string; now: Date },
    tx: Db = sql,
  ): Promise<string> {
    const token = randomBytes(32).toString('base64url')
    const ms = input.purpose === 'sensitive' ? SENSITIVE_MINUTES * 60_000 : EMAIL_LINK_DAYS * 24 * 3_600_000
    await tx`
      insert into login_tokens (person_id, token_hash, purpose, next, expires_at)
      values (${input.personId}, ${hash(token)}, ${input.purpose}, ${safeNext(input.next)},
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

  // Spends a sensitive token, once, for its owner. The update is the check, so
  // concurrent attempts can't both succeed. Inside a transaction, a later failure
  // rolls the spend back.
  static async consumeSensitive(token: string, personId: string, now: Date, tx: Db): Promise<boolean> {
    const rows = await tx`
      update login_tokens set used_at = ${now}, updated_at = ${now}
      where token_hash = ${hash(token)} and purpose = 'sensitive' and person_id = ${personId}
        and used_at is null and expires_at > ${now}
      returning id`
    return rows.length === 1
  }
}
