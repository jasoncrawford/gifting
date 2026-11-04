import { randomUUID } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { requireViewer, ensureAuthUser } from '../auth/session.js'
import { now } from '../clock.js'
import { HttpError, parseEmail, readJson } from '../http.js'
import { sql } from '../db.js'
import { mutate, type MutationCtx } from '../mutate.js'
import { env } from '../env.js'
import { LoginToken } from '../models/login-token.js'
import { Person } from '../models/person.js'
import { RateLimit } from '../models/rate-limit.js'
import { anonClient, service } from '../supabase.js'
import '../email/templates/sign-in.js'

export const accountRoutes = new Hono()

const AVATAR_PATH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/
const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }
const MIN_PASSWORD = 8

const badLink = () =>
  new HttpError(403, { error: 'That link has expired or was already used. Ask for a new one.' })

function photoUrl(path: string | null): string | null {
  if (!path) return null
  return /^https?:\/\//.test(path) ? path : service.storage.from('avatars').getPublicUrl(path).data.publicUrl
}

accountRoutes.get('/', async (c) => {
  const person = await requireViewer(c)
  const auth = person.authUserId ? (await service.auth.admin.getUserById(person.authUserId)).data.user : null
  return c.json({
    name: person.name,
    email: person.email,
    photoUrl: photoUrl(person.photoPath),
    emailPreferences: { allEmailOff: person.allEmailOff },
    hasPassword: auth?.app_metadata?.password_set === true,
    googleConnected: !!auth?.identities?.some((i) => i.provider === 'google'),
    photoPromptedAt: person.photoPromptedAt,
    eventPhotoPromptedAt: person.eventPhotoPromptedAt,
  })
})

accountRoutes.patch('/', async (c) => {
  const person = await requireViewer(c)
  const body = await readJson(c)
  const at = now()
  const sets: { name?: string; photo_path?: string | null; all_email_off?: boolean } = {}

  if ('name' in body) {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.length > 100) throw new HttpError(400, { error: 'Enter a name.' })
    sets.name = name
  }
  if ('allEmailOff' in body) {
    if (typeof body.allEmailOff !== 'boolean') throw new HttpError(400, { error: 'allEmailOff must be true or false.' })
    sets.all_email_off = body.allEmailOff
  }
  if ('photoPath' in body) {
    if (body.photoPath === null) {
      sets.photo_path = null
    } else {
      // Only a path from POST /api/account/photo whose upload has happened.
      const path = body.photoPath
      const ok = typeof path === 'string' && AVATAR_PATH.test(path) &&
        (await service.storage.from('avatars').exists(path)).data === true
      if (!ok) throw new HttpError(400, { error: 'Upload the photo first, then save it.' })
      sets.photo_path = path
    }
  }
  // Prompted times are marked as now by the server, never taken from the client.
  const stamp = (key: string): boolean => {
    if (!(key in body)) return false
    if (body[key] !== true) throw new HttpError(400, { error: `${key} can only be marked as true.` })
    return true
  }
  const markPhoto = stamp('photoPromptedAt')
  const markEventPhoto = stamp('eventPhotoPromptedAt')

  await sql`
    update people set
      name = ${sets.name ?? person.name},
      photo_path = ${'photo_path' in sets ? sets.photo_path! : person.photoPath},
      all_email_off = ${sets.all_email_off ?? person.allEmailOff},
      photo_prompted_at = ${markPhoto ? at : person.photoPromptedAt},
      event_photo_prompted_at = ${markEventPhoto ? at : person.eventPhotoPromptedAt},
      updated_at = ${at}
    where id = ${person.id}`
  return c.json({ ok: true })
})

accountRoutes.post('/photo', async (c) => {
  await requireViewer(c)
  const body = await readJson(c)
  const ext = EXTENSIONS[typeof body.contentType === 'string' ? body.contentType : 'image/jpeg']
  if (!ext) throw new HttpError(400, { error: 'Photos can be PNG, JPEG or WebP.' })
  const path = `${randomUUID()}.${ext}`
  const { data, error } = await service.storage.from('avatars').createSignedUploadUrl(path)
  if (error || !data) throw new Error(`createSignedUploadUrl failed: ${error?.message}`)
  return c.json({ uploadUrl: data.signedUrl, token: data.token, path })
})

accountRoutes.post('/sensitive-link', async (c) => {
  const person = await requireViewer(c)
  const at = now()
  if (!(await RateLimit.hit(`sensitive-link:person:${person.id}`, 5, 3600, at))) {
    throw new HttpError(429, { error: 'Too many requests. Try again later.' })
  }
  await mutate(
    (ctx) =>
      ctx.queueEmail({
        personId: person.id,
        kind: 'sensitive_link',
        dedupeKey: `sensitive_link:${person.id}:${randomUUID()}`,
        payload: { purpose: 'sensitive' },
        sendNow: true,
      }),
    { now: at },
  )
  return c.json({ ok: true })
})

// The sensitive routes share this shape: the token is spent inside the same
// transaction as the change, so a failed change gives the token back.
async function sensitive(
  c: Context,
  run: (args: { person: Person; body: Record<string, unknown>; ctx: MutationCtx; at: Date }) => Promise<Record<string, unknown> | void>,
) {
  const person = await requireViewer(c)
  const body = await readJson(c)
  const at = now()
  const token = typeof body.sensitiveToken === 'string' ? body.sensitiveToken : ''
  const extra = await mutate(
    async (ctx) => {
      if (!token || !(await LoginToken.consumeSensitive(token, person.id, at, ctx.tx))) throw badLink()
      return run({ person, body, ctx, at })
    },
    { now: at },
  )
  return c.json({ ok: true, ...extra })
}

accountRoutes.post('/email', (c) =>
  sensitive(c, async ({ person, body, ctx: { tx }, at }) => {
    const email = parseEmail(body.email)
    const taken = () => new HttpError(409, { error: 'That email address already has an account.' })
    const holder = await Person.findByEmail(email, tx)
    if (holder && holder.id !== person.id) throw taken()
    const old = person.email

    // Auth first, then the table; if the table refuses, put the auth email back.
    if (person.authUserId) {
      const { error } = await service.auth.admin.updateUserById(person.authUserId, { email, email_confirm: true })
      if (error) throw new HttpError(409, { error: 'That email address could not be used.' })
    }
    try {
      await tx`update people set email = ${email}, email_status = 'ok', updated_at = ${at} where id = ${person.id}`
    } catch (err) {
      if (person.authUserId && old) {
        await service.auth.admin.updateUserById(person.authUserId, { email: old, email_confirm: true })
      }
      if (err instanceof Error && 'code' in err && err.code === '23505') throw taken()
      throw err
    }
  }),
)

accountRoutes.post('/password', (c) =>
  sensitive(c, async ({ person, body }) => {
    const password = typeof body.password === 'string' ? body.password : ''
    if (password.length < MIN_PASSWORD) {
      throw new HttpError(400, { error: `Use at least ${MIN_PASSWORD} characters.` })
    }
    const authId = await ensureAuthUser(person)
    // app_metadata is writable only from the server: it's how settings knows a password is set.
    const { error } = await service.auth.admin.updateUserById(authId, {
      password,
      app_metadata: { password_set: true },
    })
    if (error) throw new Error(`Setting the password failed: ${error.message}`)
    // Supabase ends every session when a password changes, this one included.
    // Hand back a new one so settings stays signed in.
    const signedIn = await anonClient().auth.signInWithPassword({ email: person.email!, password })
    if (signedIn.error || !signedIn.data.session) throw new Error(`Sign-in after password change failed: ${signedIn.error?.message}`)
    const { access_token, refresh_token } = signedIn.data.session
    return { access_token, refresh_token }
  }),
)

accountRoutes.delete('/', (c) =>
  sensitive(c, async ({ person, ctx, at }) => {
    const { tx } = ctx
    const memberships = await tx`select event_id from event_members where person_id = ${person.id} and removed_at is null`
    // Events they created go to the earliest-added participant who remains.
    const created = await tx`select id from events where creator_id = ${person.id}`
    for (const { id } of created) {
      const [heir] = await tx`
        select person_id from event_members
        where event_id = ${id} and person_id <> ${person.id} and participates and removed_at is null
        order by created_at, id limit 1`
      if (heir) {
        await tx`update events set creator_id = ${heir.person_id}, updated_at = ${at} where id = ${id}`
        ctx.signal({ kind: 'event_changed', eventId: id, actorId: person.id, idea: null })
      }
    }
    await tx`update event_members set removed_at = ${at}, updated_at = ${at}
             where person_id = ${person.id} and removed_at is null`
    await tx`update reply_tokens set revoked_at = ${at}, updated_at = ${at}
             where person_id = ${person.id} and revoked_at is null`
    await tx`update login_tokens set expires_at = ${at}, updated_at = ${at}
             where person_id = ${person.id} and expires_at > ${at}`
    await tx`update people set name = 'Former member', email = null, photo_path = null, auth_user_id = null,
               all_email_off = true, photo_prompted_at = null, event_photo_prompted_at = null, updated_at = ${at}
             where id = ${person.id}`
    // Last, so a failure above leaves the login intact.
    if (person.authUserId) {
      const { error } = await service.auth.admin.deleteUser(person.authUserId)
      if (error) throw new Error(`Deleting the auth user failed: ${error.message}`)
    }
    for (const { event_id } of memberships) {
      ctx.signal({ kind: 'members_changed', eventId: event_id, actorId: person.id, idea: null })
    }
  }),
)
