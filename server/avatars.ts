import { randomUUID } from 'node:crypto'
import { now } from './clock.js'
import { HttpError, UUID_PATTERN } from './http.js'
import { RateLimit } from './models/rate-limit.js'
import { storeAsSrgb } from './storage.js'
import { service } from './supabase.js'

// An avatar's object name starts with the id of the person it shows, whoever uploaded it, so it is
// theirs: one person can't claim (or delete) another's, and an account's deletion takes it along.
const avatarPath = (personId: string) => new RegExp(`^${personId}/${UUID_PATTERN}\\.(png|jpg|webp|gif)$`)
const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

// A signed address to upload a new photo of `subjectId`. The limit is the uploader's, so uploading
// for others doesn't add to it.
export async function avatarUpload(uploaderId: string, subjectId: string, contentType: unknown) {
  const ext = EXTENSIONS[typeof contentType === 'string' ? contentType : 'image/jpeg']
  if (!ext) throw new HttpError(400, { error: 'Photos can be JPEG, PNG, WebP or GIF.' })
  if (!(await RateLimit.hit(`photo:person:${uploaderId}`, 20, 3600, now()))) {
    throw new HttpError(429, { error: 'Too many uploads. Try again later.' })
  }
  const path = `${subjectId}/${randomUUID()}.${ext}`
  const { data, error } = await service.storage.from('avatars').createSignedUploadUrl(path)
  if (error || !data) throw new Error(`createSignedUploadUrl failed: ${error?.message}`)
  return { uploadUrl: data.signedUrl, token: data.token, path }
}

// The photo path to store for `subjectId`: null to clear it, or only a path from avatarUpload for
// them whose upload has happened, which is then redone in sRGB.
export async function parseAvatarPath(subjectId: string, value: unknown): Promise<string | null> {
  if (value === null) return null
  const ok =
    typeof value === 'string' && avatarPath(subjectId).test(value) && (await service.storage.from('avatars').exists(value)).data === true
  if (!ok) throw new HttpError(400, { error: 'Upload the photo first, then save it.' })
  const ext = value.slice(value.lastIndexOf('.') + 1)
  const contentType = Object.keys(EXTENSIONS).find((type) => EXTENSIONS[type] === ext)!
  await storeAsSrgb('avatars', value, contentType)
  return value
}
