import { env } from '../env.js'
import { sql, type Db } from '../db.js'
import { LoginToken, safeNext } from '../models/login-token.js'

// A 30-day, reusable sign-in link. Every email template builds its links with this,
// at render time, so no raw token is ever stored in the outbox.
export async function linkFor(personId: string, path: string, now: Date, tx: Db = sql): Promise<string> {
  const next = safeNext(path)
  const token = await LoginToken.create({ personId, purpose: 'email_link', next, now }, tx)
  return `${env.APP_URL}/l/${token}?next=${encodeURIComponent(next)}`
}

// A single-use link, good for 15 minutes, for changing an email or password or deleting the account.
export async function sensitiveLinkFor(personId: string, now: Date, tx: Db = sql): Promise<string> {
  const token = await LoginToken.create({ personId, purpose: 'sensitive', next: '/settings', now }, tx)
  return `${env.APP_URL}/settings?sensitive=${token}`
}

// Mailed to a new address: opening it proves control of that address.
export async function emailChangeLinkFor(personId: string, newEmail: string, now: Date, tx: Db = sql): Promise<string> {
  const token = await LoginToken.create({ personId, purpose: 'email_change', next: '/settings', now, newEmail }, tx)
  return `${env.APP_URL}/settings?confirmEmail=${token}`
}
