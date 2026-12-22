import { UNIQUE_VIOLATION } from './db.js'

// Makes something from a draft at most once, for a draft the browser may send again after losing the
// answer. `earlier` finds what the same draft already made (by its client token, kept unique by an
// index); a second send gets that back, and so does the loser of two sends at the same moment.
export async function once<T>(
  earlier: () => Promise<T | null>,
  make: () => Promise<T>,
): Promise<{ made: T; repeated: boolean }> {
  const found = await earlier()
  if (found) return { made: found, repeated: true }
  try {
    return { made: await make(), repeated: false }
  } catch (err) {
    const raced = (err as { code?: string }).code === UNIQUE_VIOLATION && (await earlier())
    if (raced) return { made: raced, repeated: true }
    throw err
  }
}
