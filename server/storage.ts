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
