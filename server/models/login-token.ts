import { createHash, randomBytes, randomInt } from 'node:crypto'
import { sql, type Db } from '../db.js'
import { env } from '../env.js'

export const EMAIL_LINK_DAYS = 30
export const SENSITIVE_MINUTES = 15
export const CODE_MINUTES = 15

type Purpose = 'email_link' | 'sensitive' | 'email_change' | 'email_code'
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

// A code is only six digits, so it is hashed with its person: the same code for two people, or
// for one person on different days, is a different row. Anything but digits is dropped first, so
// "482 913" is read as 482913.
const codeHash = (personId: string, code: string) => hash(`code:${personId}:${code.replace(/\D/g, '')}`)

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

  // A six-digit code mailed with a sign-in link, for an app the link can't open (a home-screen web
  // app on iOS, whose links all open in Safari). Returns the code; only its hash is stored. Good once,
  // for CODE_MINUTES, and only while it is the person's newest.
  static async createCode(input: { personId: string; next: string; now: Date; sentTo: string }, tx: Db = sql): Promise<string> {
    const expiresAt = new Date(input.now.getTime() + CODE_MINUTES * 60_000)
    // The person's earlier codes hold their hashes, so a repeat is drawn again.
    for (;;) {
      const code = String(randomInt(1_000_000)).padStart(6, '0')
      const rows = await tx`
        insert into login_tokens (person_id, token_hash, purpose, next, sent_to, expires_at)
        values (${input.personId}, ${codeHash(input.personId, code)}, 'email_code', ${safeNext(input.next)},
                ${input.sentTo.toLowerCase()}, ${expiresAt})
        on conflict (token_hash) do nothing
        returning id`
      if (rows.length === 1) return code
    }
  }

  // Spends a code, once, if it is the person's newest, unexpired, and they still have the address it
  // was mailed to. The update is the check, so concurrent attempts can't both succeed. Returns where
  // the mail was taking them.
  static async consumeCode(personId: string, code: string, now: Date, tx: Db = sql): Promise<{ next: string } | null> {
    const [row] = await tx`
      update login_tokens t set used_at = ${now}, updated_at = ${now}
      from people p
      where t.id = (select id from login_tokens where person_id = ${personId} and purpose = 'email_code'
                    order by expires_at desc, created_at desc limit 1)
        and t.token_hash = ${codeHash(personId, code)} and t.used_at is null and t.expires_at > ${now}
        and p.id = t.person_id and lower(p.email) = t.sent_to
      returning t.next`
    return row ? { next: row.next } : null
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
