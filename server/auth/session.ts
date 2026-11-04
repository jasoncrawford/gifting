import type { Context } from 'hono'
import type { User } from '@supabase/supabase-js'
import { sql } from '../db.js'
import { HttpError } from '../http.js'
import { Person } from '../models/person.js'
import { service } from '../supabase.js'

const unauthorized = () => new HttpError(401, { error: 'Sign in to continue.' })

// Names and photos from the identity provider (Google) travel in user_metadata.
function profileOf(user: User): { name: string; photo: string | null } {
  const m = user.user_metadata ?? {}
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const name = str(m.full_name) ?? str(m.name) ?? user.email?.split('@')[0] ?? 'Someone'
  return { name, photo: str(m.avatar_url) ?? str(m.picture) }
}

// Verifies the bearer token with Supabase Auth and finds the Person it belongs to:
// by auth user id, else by a *verified* email (linking the two), else a new Person
// for a verified email nobody has used. An unverified email never attaches to, or
// claims, a Person: otherwise anyone could take over an invited person's account
// and their gift threads by signing up with their address.
export async function requireViewer(c: Context): Promise<Person> {
  const header = c.req.header('authorization') ?? ''
  const token = /^Bearer (.+)$/i.exec(header)?.[1]
  if (!token) throw unauthorized()
  const { data, error } = await service.auth.getUser(token)
  const user = data?.user
  if (error || !user) throw unauthorized()

  const linked = await Person.findByAuthUser(user.id)
  if (linked) return linked

  if (!user.email || !user.email_confirmed_at) throw unauthorized()
  const existing = await Person.findByEmail(user.email)
  if (existing) {
    // Link only a person who has no login yet; the unique index makes a race safe.
    const [row] = await sql`
      update people set auth_user_id = ${user.id}, updated_at = now()
      where id = ${existing.id} and auth_user_id is null returning id`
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
  const created = await service.auth.admin.createUser({
    email: person.email,
    email_confirm: true,
    user_metadata: { name: person.name },
  })
  let authId = created.data.user?.id
  if (!authId) {
    // An auth user already holds this address (for example a password signup).
    const found = await service.auth.admin.generateLink({ type: 'magiclink', email: person.email })
    authId = found.data.user?.id
    if (!authId) throw new Error(`Could not create or find an auth user: ${created.error?.message}`)
  }
  await sql`update people set auth_user_id = ${authId}, updated_at = now()
            where id = ${person.id} and auth_user_id is null`
  const fresh = await Person.get(person.id)
  if (fresh?.authUserId !== authId) throw new Error('Auth user is linked to a different person')
  return authId
}
