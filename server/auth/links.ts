import { env } from '../env.js'
import { sql, type Db } from '../db.js'
import { LoginToken, safeNext } from '../models/login-token.js'

// A 30-day, reusable sign-in link. Every email template builds its links with this,
// at render time, so no raw token is ever stored in the outbox. `to` is who it is going to and at
// which address: the link works only while they still have it.
export type LinkTo = { id: string; email: string | null }

function sentTo(to: LinkTo): string {
  if (!to.email) throw new Error(`A link for person ${to.id} needs an address to be sent to`)
  return to.email
}

export async function linkFor(to: LinkTo, path: string, now: Date, tx: Db = sql): Promise<string> {
  const next = safeNext(path)
  const token = await LoginToken.create({ personId: to.id, purpose: 'email_link', next, now, sentTo: sentTo(to) }, tx)
  return `${env.APP_URL}/l/${token}?next=${encodeURIComponent(next)}`
}

// The code that goes with a sign-in or sign-up link, for an app the link can't open. Typed in, it
// signs in and goes to the same place.
export async function codeFor(to: LinkTo, path: string, now: Date, tx: Db = sql): Promise<string> {
  return LoginToken.createCode({ personId: to.id, next: path, now, sentTo: sentTo(to) }, tx)
}

// A single-use link, good for 15 minutes, for changing an email or password or deleting the account.
export async function sensitiveLinkFor(to: LinkTo, now: Date, tx: Db = sql): Promise<string> {
  const token = await LoginToken.create({ personId: to.id, purpose: 'sensitive', next: '/settings', now, sentTo: sentTo(to) }, tx)
  return `${env.APP_URL}/settings?sensitive=${token}`
}

// Mailed to a new address: opening it proves control of that address.
export async function emailChangeLinkFor(personId: string, newEmail: string, requestedFrom: string, now: Date, tx: Db = sql): Promise<string> {
  const token = await LoginToken.create(
    { personId, purpose: 'email_change', next: '/settings', now, newEmail, sentTo: newEmail, requestedFrom },
    tx,
  )
  return `${env.APP_URL}/settings?confirmEmail=${token}`
}
