import { toSrgb } from './images.js'
import { service } from './supabase.js'

// Removes stored objects once the database change that orphaned them has committed.
// A failure is logged and never thrown: the request has already succeeded.
export async function removeObjects(bucket: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return
  try {
    const { error } = await service.storage.from(bucket).remove(paths)
    if (error) console.error(`Could not remove ${paths.length} object(s) from ${bucket}: ${error.message}`)
  } catch (err) {
    console.error(`Could not remove ${paths.length} object(s) from ${bucket}:`, err)
  }
}

export const YEAR_SECONDS = 365 * 24 * 60 * 60

// Signed read links for stored objects, by path. A failure throws: a caller that can't show the
// photo would rather retry than send without it.
export async function signedUrls(bucket: string, paths: string[], seconds: number): Promise<Map<string, string>> {
  const urls = new Map<string, string>()
  if (paths.length === 0) return urls
  const { data, error } = await service.storage.from(bucket).createSignedUrls(paths, seconds)
  if (error || !data) throw new Error(`createSignedUrls failed: ${error?.message}`)
  for (const d of data) if (d.signedUrl && d.path) urls.set(d.path, d.signedUrl)
  for (const p of paths) if (!urls.has(p)) console.error(`No signed link for ${p} in ${bucket}`)
  return urls
}

// Redoes a stored photo in sRGB in place, before its path is accepted. A failure leaves the photo
// as it was: an off color isn't worth refusing it over.
export async function storeAsSrgb(bucket: string, path: string, contentType: string): Promise<void> {
  try {
    const { data, error } = await service.storage.from(bucket).download(path)
    if (error || !data) throw new Error(error?.message ?? 'no data')
    const redone = await toSrgb(new Uint8Array(await data.arrayBuffer()), contentType)
    if (!redone) return
    const put = await service.storage.from(bucket).upload(path, redone, { contentType, upsert: true, cacheControl: '3600' })
    if (put.error) throw new Error(put.error.message)
  } catch (err) {
    console.error(`Could not redo ${bucket}/${path} in sRGB:`, err)
  }
}
