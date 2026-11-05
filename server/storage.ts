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
