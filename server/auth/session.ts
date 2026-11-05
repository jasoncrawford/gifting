import type { Context } from 'hono'
import { isAuthSessionMissingError, type AuthError, type User } from '@supabase/supabase-js'
import { sql } from '../db.js'
import { HttpError } from '../http.js'
import { Person } from '../models/person.js'
import { anonClient, service } from '../supabase.js'

const unauthorized = () => new HttpError(401, { error: 'Sign in to continue.' })

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)

// A new person's name and photo. user_metadata is writable by the user, so the
// photo comes only from a Google identity, whose data the provider supplies, and
// only as an https URL. The name is capped either way.
export function profileOf(user: User): { name: string; photo: string | null } {
  const google = user.identities?.find((i) => i.provider === 'google')?.identity_data ?? {}
  const m = user.user_metadata ?? {}
  const name = str(google.full_name) ?? str(google.name) ?? str(m.full_name) ?? str(m.name) ?? user.email?.split('@')[0] ?? 'Someone'
  const photo = str(google.avatar_url) ?? str(google.picture)
  return { name: name.slice(0, 100), photo: photo && /^https:\/\//.test(photo) ? photo : null }
}

// The signed-in person, if the request carries a good session; otherwise null.
// For routes that answer differently for a known viewer but work without one.
export async function optionalViewer(c: Context): Promise<Person | null> {
  if (!bearerToken(c)) return null
  try {
    return await requireViewer(c)
  } catch {
    return null
  }
}

export function bearerToken(c: Context): string | null {
  return /^Bearer (.+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? null
}

// Passwords belong to this server, not Supabase Auth. A session made by signing
// in with a password at Supabase (for example after a forwarded link let someone
// call updateUser({password})) carries the amr method "password", and is refused.
function signedInWithSupabasePassword(token: string): boolean {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    return Array.isArray(claims.amr) && claims.amr.some((a: { method?: string }) => a?.method === 'password')
  } catch {
    return true
  }
}

// A bad or revoked token is a 401 or 403 from Auth. The client also reports a missing session, as a 400.
function tokenRefused(error: AuthError): boolean {
  return error.status === 401 || error.status === 403 || isAuthSessionMissingError(error)
}

// Verifies the bearer token with Supabase Auth and finds the Person it belongs to:
// by auth user id, else by a *verified* email (linking the two), else a new Person
// for a verified email nobody has used. An unverified email never attaches to, or
// claims, a Person: otherwise anyone could take over an invited person's account
// and their gift threads by signing up with their address.
export async function requireViewer(c: Context): Promise<Person> {
  const token = bearerToken(c)
  if (!token) throw unauthorized()
  const { data, error } = await service.auth.getUser(token)
  // Only Auth saying the token is bad signs someone out. An outage, a timeout, its rate limit or
  // anything else is our failure, not theirs, and surfaces as a 500.
  if (error && !tokenRefused(error)) {
    throw new Error(`Verifying the token failed: ${error.name} ${error.status ?? ''} ${error.message}`)
  }
  const user = data?.user
  // The server verified the token above, so its claims can be trusted.
  if (error || !user || signedInWithSupabasePassword(token)) throw unauthorized()

  const linked = await Person.findByAuthUser(user.id)
  if (linked) {
    // The login and the person must still name the same address.
    if (!user.email || user.email.toLowerCase() !== linked.email?.toLowerCase()) throw unauthorized()
    return linked
  }

  if (!user.email || !user.email_confirmed_at) throw unauthorized()
  const existing = await Person.findByEmail(user.email)
  if (existing) {
    // Link only a person who has no login yet and still has the address read above (a correction
    // may have changed it since); the unique index makes a race safe.
    const [row] = await sql`
      update people set auth_user_id = ${user.id}, updated_at = now()
      where id = ${existing.id} and auth_user_id is null and lower(email) = lower(${existing.email!})
      returning id`
    const person = row ? await Person.get(existing.id) : await Person.findByAuthUser(user.id)
    if (!person || person.authUserId !== user.id) throw unauthorized()
    return person
  }

  const { name, photo } = profileOf(user)
  const [created] = await sql`
    insert into people (name, email, photo_path, auth_user_id)
    values (${name}, ${user.email}, ${photo}, ${user.id})
    on conflict do nothing returning id`
  // A concurrent request may have created or linked the person first.
  const person = created ? await Person.get(created.id) : await Person.findByAuthUser(user.id)
  if (!person) throw unauthorized()
  return person
}

// The person's Supabase auth user, created and linked on first need, with the
// email already confirmed: the person got here through a link sent to that address.
export async function ensureAuthUser(person: Person): Promise<string> {
  if (person.authUserId) return person.authUserId
  if (!person.email) throw new HttpError(400, { error: 'This account has no email address.' })
  const create = () =>
    service.auth.admin.createUser({ email: person.email!, email_confirm: true, user_metadata: { name: person.name } })
  let created = await create()
  if (!created.data.user) {
    // An auth user already holds this address. Adopt it only if its email was confirmed.
    // An unconfirmed one could carry a password an attacker chose, which a
    // magic-link sign-in would otherwise confirm and keep, so it is replaced.
    const found = (await service.auth.admin.generateLink({ type: 'magiclink', email: person.email })).data?.user
    if (!found) throw new Error(`Could not create or find an auth user: ${created.error?.message}`)
    if (found.email_confirmed_at) {
      return linkAuthUser(person, found.id)
    }
    const removed = await service.auth.admin.deleteUser(found.id)
    if (removed.error) throw new Error(`Could not replace an unconfirmed auth user: ${removed.error.message}`)
    created = await create()
    if (!created.data.user) throw new Error(`Could not create an auth user: ${created.error?.message}`)
  }
  return linkAuthUser(person, created.data.user.id)
}

// The auth user was made for the address read, so it is linked only while the row still has that
// address. If a correction changed it meanwhile, nothing is linked and the link is expired.
async function linkAuthUser(person: Person, authId: string): Promise<string> {
  await sql`update people set auth_user_id = ${authId}, updated_at = now()
            where id = ${person.id} and auth_user_id is null and lower(email) = lower(${person.email!})`
  const fresh = await Person.get(person.id)
  if (fresh?.authUserId === authId) return authId
  if (!fresh?.authUserId) throw new HttpError(410, { expired: true })
  throw new Error('Auth user is linked to a different person')
}

export type Session = { access_token: string; refresh_token: string }

// Supabase mints a one-time hash for the person's address, and a separate anon
// client trades it for a session. The amr method is not "password".
export async function issueSession(person: Person): Promise<Session> {
  const authId = await ensureAuthUser(person)
  const link = await service.auth.admin.generateLink({ type: 'magiclink', email: person.email! })
  const hashed = link.data?.properties?.hashed_token
  if (!hashed) throw new Error(`generateLink failed: ${link.error?.message}`)
  // The address is looked up by email; it must land on the user this person is linked to.
  if (link.data.user?.id !== authId) throw new Error(`Auth user for person ${person.id} does not match its email`)
  const { data, error } = await anonClient().auth.verifyOtp({ token_hash: hashed, type: 'email' })
  if (error || !data.session) throw new Error(`verifyOtp failed: ${error?.message}`)
  return { access_token: data.session.access_token, refresh_token: data.session.refresh_token }
}
