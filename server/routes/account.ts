import { randomUUID } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { hashPassword } from '../auth/password.js'
import { bearerToken, issueSession, requireViewer } from '../auth/session.js'
import { now } from '../clock.js'
import { HttpError, NOT_FOUND_BODY, parseEmail, readJson } from '../http.js'
import { mutate, type MutationCtx } from '../mutate.js'
import { LoginToken } from '../models/login-token.js'
import { Person } from '../models/person.js'
import { RateLimit } from '../models/rate-limit.js'
import { service } from '../supabase.js'
import '../email/templates/sign-in.js'

export const accountRoutes = new Hono()

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
// An avatar's object name starts with its owner's id, so one person can't claim (or delete) another's.
const avatarPath = (personId: string) => new RegExp(`^${personId}/${UUID}\\.(png|jpg|webp|gif)$`)
const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}
const MIN_PASSWORD = 8

const badLink = () =>
  new HttpError(403, { error: 'That link has expired or was already used. Ask for a new one.' })
const emailTaken = () => new HttpError(409, { error: 'That email address already has an account.' })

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
    hasPassword: person.passwordHash !== null,
    googleConnected: !!auth?.identities?.some((i) => i.provider === 'google'),
    photoPromptedAt: person.photoPromptedAt,
    eventPhotoPromptedAt: person.eventPhotoPromptedAt,
  })
})

accountRoutes.patch('/', async (c) => {
  const person = await requireViewer(c)
  const body = await readJson(c)
  const at = now()
  const fields: Parameters<Person['update']>[0] = {}

  if ('name' in body) {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.length > 100) throw new HttpError(400, { error: 'Enter a name.' })
    fields.name = name
  }
  if ('allEmailOff' in body) {
    if (typeof body.allEmailOff !== 'boolean') throw new HttpError(400, { error: 'allEmailOff must be true or false.' })
    fields.allEmailOff = body.allEmailOff
  }
  if ('photoPath' in body) {
    if (body.photoPath === null) {
      fields.photoPath = null
    } else {
      // Only a path from POST /api/account/photo whose upload has happened.
      const path = body.photoPath
      const ok =
        typeof path === 'string' && avatarPath(person.id).test(path) && (await service.storage.from('avatars').exists(path)).data === true
      if (!ok) throw new HttpError(400, { error: 'Upload the photo first, then save it.' })
      fields.photoPath = path
    }
  }
  // Prompted times are marked as now by the server, never taken from the client.
  for (const [key, field] of [
    ['photoPromptedAt', 'photoPromptedAt'],
    ['eventPhotoPromptedAt', 'eventPhotoPromptedAt'],
  ] as const) {
    if (!(key in body)) continue
    if (body[key] !== true) throw new HttpError(400, { error: `${key} can only be marked as true.` })
    fields[field] = at
  }

  await person.update(fields, at)
  return c.json({ ok: true })
})

accountRoutes.post('/photo', async (c) => {
  const person = await requireViewer(c)
  const body = await readJson(c)
  const ext = EXTENSIONS[typeof body.contentType === 'string' ? body.contentType : 'image/jpeg']
  if (!ext) throw new HttpError(400, { error: 'Photos can be JPEG, PNG, WebP or GIF.' })
  if (!(await RateLimit.hit(`photo:person:${person.id}`, 20, 3600, now()))) {
    throw new HttpError(429, { error: 'Too many uploads. Try again later.' })
  }
  const path = `${person.id}/${randomUUID()}.${ext}`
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
  run: (args: {
    person: Person
    body: Record<string, unknown>
    ctx: MutationCtx
    at: Date
    jwt: string
  }) => Promise<Record<string, unknown> | void>,
) {
  const person = await requireViewer(c)
  const body = await readJson(c)
  const at = now()
  const token = typeof body.sensitiveToken === 'string' ? body.sensitiveToken : ''
  const extra = await mutate(
    async (ctx) => {
      if (!token || !(await LoginToken.consumeSensitive(token, person.id, at, ctx.tx))) throw badLink()
      return run({ person, body, ctx, at, jwt: bearerToken(c)! })
    },
    { now: at },
  )
  return c.json({ ok: true, ...extra })
}

// Step one of an email change: check the address is free and mail a confirmation
// to it. Nothing changes until its owner opens the link.
accountRoutes.post('/email', (c) =>
  sensitive(c, async ({ person, body, ctx }) => {
    const email = parseEmail(body.email)
    const holder = await Person.findByEmail(email, ctx.tx)
    if ((holder && holder.id !== person.id) || (await Person.authEmailTaken(email, person.authUserId, ctx.tx))) {
      throw emailTaken()
    }
    await ctx.queueEmail({
      personId: person.id,
      kind: 'email_change',
      dedupeKey: `email_change:${person.id}:${randomUUID()}`,
      payload: { newEmail: email },
      sendNow: true,
    })
    return { pending: true }
  }),
)

// Step two. Holding the mailed link proves control of the new address, and the
// signed-in viewer must be the person who asked, so a mistyped address's owner
// can't take the account. Anyone else gets the standard 404, and the token stays unspent.
accountRoutes.post('/email/confirm', async (c) => {
  const viewer = await requireViewer(c)
  const body = await readJson(c)
  const token = typeof body.token === 'string' ? body.token : ''
  const at = now()
  await mutate(
    async ({ tx }) => {
      const claim = token ? await LoginToken.consumeEmailChange(token, at, tx) : null
      if (!claim) throw badLink()
      if (claim.personId !== viewer.id) throw new HttpError(404, NOT_FOUND_BODY)
      const person = await Person.get(claim.personId, tx)
      if (!person?.email) throw badLink()
      const holder = await Person.findByEmail(claim.newEmail, tx)
      if ((holder && holder.id !== person.id) || (await Person.authEmailTaken(claim.newEmail, person.authUserId, tx))) {
        throw emailTaken()
      }

      // Auth first, then the table; if the table refuses, put the auth email back.
      const old = person.email
      if (person.authUserId) {
        const { error } = await service.auth.admin.updateUserById(person.authUserId, {
          email: claim.newEmail,
          email_confirm: true,
        })
        if (error) throw new Error(`Updating the auth email failed: ${error.message}`)
      }
      try {
        await person.changeEmail(claim.newEmail, at, tx)
      } catch (err) {
        if (person.authUserId) {
          const restored = await service.auth.admin.updateUserById(person.authUserId, { email: old, email_confirm: true })
          if (restored.error) {
            console.error(`Could not restore auth email for person ${person.id}: ${restored.error.message}`)
          }
        }
        if (err instanceof Error && 'code' in err && err.code === '23505') throw emailTaken()
        throw err
      }
      // Links sent to the old address must not keep working.
      await LoginToken.expireOpen(person.id, at, tx)
    },
    { now: at },
  )
  return c.json({ ok: true })
})

accountRoutes.post('/password', (c) =>
  sensitive(c, async ({ person, body, ctx, at, jwt }) => {
    const password = typeof body.password === 'string' ? body.password : ''
    if (password.length < MIN_PASSWORD) {
      throw new HttpError(400, { error: `Use at least ${MIN_PASSWORD} characters.` })
    }
    await person.update({ passwordHash: await hashPassword(password) }, at, ctx.tx)
    // Every session ends, so anyone holding an old one is out. Email links are not revoked.
    const out = await service.auth.admin.signOut(jwt, 'global')
    if (out.error) throw new Error(`Ending sessions failed: ${out.error.message}`)
    try {
      const { access_token, refresh_token } = await issueSession(person)
      return { access_token, refresh_token }
    } catch (err) {
      // The password is set. The client should ask the person to sign in again.
      console.error('Sign-in after password change failed:', err)
      return { signInAgain: true }
    }
  }),
)

accountRoutes.delete('/', (c) =>
  sensitive(c, async ({ person, ctx, at }) => {
    const { left, handedOver } = await person.anonymize(at, ctx.tx)
    for (const eventId of handedOver) {
      ctx.signal({ kind: 'event_changed', eventId, actorId: person.id, idea: null })
    }
    for (const eventId of left) {
      ctx.signal({ kind: 'members_changed', eventId, actorId: person.id, idea: null })
    }
    // Last, so a failure above leaves the login intact.
    if (person.authUserId) {
      const { error } = await service.auth.admin.deleteUser(person.authUserId)
      if (error) throw new Error(`Deleting the auth user failed: ${error.message}`)
    }
    if (person.photoPath?.startsWith(`${person.id}/`)) {
      const removed = await service.storage.from('avatars').remove([person.photoPath])
      if (removed.error) console.error(`Could not remove avatar for person ${person.id}: ${removed.error.message}`)
    }
  }),
)
