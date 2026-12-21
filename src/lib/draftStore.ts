// Drafts kept on this device, so that what a person typed or chose comes back after the page is lost
// before it was saved: a reload or close with no warning (iOS Safari never warns), a tab the browser
// discarded, or a session that ran out. Each draft belongs to one person, and is only ever given back to
// them. Everything is held in memory once loaded, so a form can read its draft as it first renders; the
// backend (IndexedDB, in drafts.ts) is written behind.

// A draft not changed for this long is dropped.
export const DRAFT_LIFE_MS = 7 * 24 * 60 * 60 * 1000

export type Kept = { person: string; key: string; value: unknown; at: number }

export type KeptBackend = {
  all: () => Promise<Kept[]>
  put: (kept: Kept) => void
  remove: (person: string, key: string) => void
  // Removes every stored draft whose person `drop` picks, read here or not.
  removeWhere: (drop: (person: string) => boolean) => void
}

const id = (person: string, key: string) => `${person}|${key}`

export class DraftStore {
  private kept = new Map<string, Kept>()
  // Changed while loading: what was read from storage is older.
  private touched = new Set<string>()
  private loading = false
  private person: string | null = null
  // Signed out on purpose while loading: what is read late of theirs is dropped too.
  private dropped = new Set<string>()

  constructor(
    private backend: KeptBackend,
    private now: () => number = Date.now,
  ) {}

  async load(): Promise<void> {
    this.loading = true
    let rows: Kept[] = []
    try {
      rows = await this.backend.all()
    } catch {
      // No storage (a private window, say): drafts last only as long as the page.
    }
    this.loading = false
    for (const row of rows) {
      const at = id(row.person, row.key)
      if (this.touched.has(at) || this.dropped.has(row.person)) continue
      if (this.now() - row.at > DRAFT_LIFE_MS) this.backend.remove(row.person, row.key)
      else this.kept.set(at, row)
    }
    this.touched.clear()
    this.dropped.clear()
    if (this.person) this.dropAllBut(this.person)
  }

  // Someone signed in (or no one is). Whoever signs in, no one else's drafts stay on the device. With no
  // one signed in (a session that ran out, say) everything stays, for its person to come back to.
  signedIn(person: string | null): void {
    this.person = person
    if (person) this.dropAllBut(person)
  }

  get<T>(person: string, key: string): T | undefined {
    return this.kept.get(id(person, key))?.value as T | undefined
  }

  set(person: string, key: string, value: unknown): void {
    const kept = { person, key, value, at: this.now() }
    this.note(kept.person, key)
    this.kept.set(id(person, key), kept)
    this.backend.put(kept)
  }

  remove(person: string, key: string): void {
    this.note(person, key)
    if (this.kept.delete(id(person, key)) || this.loading) this.backend.remove(person, key)
  }

  removeAllOf(person: string): void {
    this.dropWhere((p) => p === person)
    if (this.loading) this.dropped.add(person)
  }

  private dropAllBut(person: string): void {
    this.dropWhere((p) => p !== person)
  }

  private dropWhere(drop: (person: string) => boolean): void {
    for (const [at, k] of [...this.kept]) if (drop(k.person)) this.kept.delete(at)
    this.backend.removeWhere(drop)
  }

  private note(person: string, key: string): void {
    if (this.loading) this.touched.add(id(person, key))
  }
}
