import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { DraftStore, type Kept, type KeptBackend } from './draftStore'
import { fromStorable, toStorable } from './keptFiles'
import { supabase } from './supabase'

// Keeps each form's draft on this device as it changes, and gives it back when the form is shown again,
// for the same person: after a reload or close that nothing warned about (iOS Safari never warns, and a
// tab the browser discards can't), or after signing in again once a session ran out. See draftStore.ts.
//
// A draft is dropped once it is saved (its form has nothing left to keep), cancelled, or left on purpose
// (its form goes away while its person is still signed in). A save that is cut off on its way leaves it
// kept, so it comes back. Passwords are never kept: a form keeps only that one was typed.
//
// IndexedDB, not localStorage, so that chosen photos can be kept with the text (as bytes: keptFiles.ts).

const DB = 'under-wraps-drafts'
const STORE = 'drafts'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: ['person', 'key'] })
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function indexedDbBackend(): KeptBackend {
  let db: Promise<IDBDatabase> | null = null
  const connect = () => {
    db = openDb().then((open) => {
      // iOS Safari can close the connection while the app is in the background; open it again next time.
      open.onclose = () => (db = null)
      open.onversionchange = () => {
        open.close()
        db = null
      }
      return open
    })
    return db
  }
  const store = async (mode: IDBTransactionMode) => {
    try {
      return (await (db ?? connect())).transaction(STORE, mode).objectStore(STORE)
    } catch {
      // A connection that failed or was lost: try once more with a new one.
      return (await connect()).transaction(STORE, mode).objectStore(STORE)
    }
  }
  // Writes go in the order they were made, each once the one before has started (a photo is read into
  // bytes first). A failed one loses only what the page still holds.
  let writes: Promise<unknown> = Promise.resolve()
  const write = (work: (s: IDBObjectStore) => void, ready: Promise<unknown> = Promise.resolve()) => {
    writes = writes
      .then(() => ready)
      // The transaction opens only once there is nothing left to wait for, so it can't end unused.
      .then(() => store('readwrite'))
      .then(work)
      .catch(() => {
        db = null
      })
  }
  return {
    all: async () => {
      const s = await store('readonly')
      return new Promise<Kept[]>((resolve, reject) => {
        const req = s.getAll()
        req.onsuccess = () => resolve((req.result as Kept[]).map((k) => ({ ...k, value: fromStorable(k.value) })))
        req.onerror = () => reject(req.error)
      })
    },
    put: (kept) => {
      let value: unknown
      write(
        (s) => s.put({ ...kept, value }),
        toStorable(kept.value).then((v) => (value = v)),
      )
    },
    remove: (person, key) => write((s) => s.delete([person, key])),
    removeWhere: (drop) =>
      write((s) => {
        const req = s.openCursor()
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor) return
          if (drop((cursor.value as Kept).person)) cursor.delete()
          cursor.continue()
        }
      }),
  }
}

const drafts = new DraftStore(indexedDbBackend())

// Who is signed in, as the drafts see it: undefined until the stored session has been read.
let person: string | null | undefined
supabase.auth.onAuthStateChange((_event, session) => {
  person = session?.user.id ?? null
  drafts.signedIn(person)
})

// Reads what is kept, before the app first renders, so a form can start from its draft. Storage that
// is slow to open isn't waited on for long: drafts are then kept from here on, but none come back.
export function loadDrafts(): Promise<void> {
  return Promise.race([drafts.load(), new Promise<void>((resolve) => setTimeout(resolve, 1500))])
}

// Drops every draft the signed-in person has, as they sign out on purpose.
export function dropDrafts(): void {
  if (person) drafts.removeAllOf(person)
}

// Whether a draft came back on this page, for the note that says so.
let restoredOn: string | null = null
const listeners = new Set<() => void>()
function noteRestored() {
  if (restoredOn === location.pathname) return
  restoredOn = location.pathname
  listeners.forEach((l) => l())
}

// Whether a draft came back on the page now showing, and how to put the note away.
export function useRestoredNote(pathname: string): [boolean, () => void] {
  const on = useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => restoredOn,
  )
  const dismiss = () => {
    restoredOn = null
    listeners.forEach((l) => l())
  }
  // Gone with the page it was about.
  useEffect(() => {
    if (restoredOn !== null && restoredOn !== pathname) dismiss()
  })
  return [on === pathname, dismiss]
}

// The draft kept for `key`, read once as the component first renders, for the form to start from.
export function useKeptDraft<T>(key: string): T | undefined {
  const [kept] = useState(() => (person ? drafts.get<T>(person, key) : undefined))
  return kept
}

// Keeps `value` for `key` as it changes; null means nothing to keep, and drops what this form kept.
// Values may hold Files, which are kept as they are. Use with useKeptDraft, to start from what was kept:
// a form that shows its kept draft again says so ("Restored what you were writing."), unless `quiet`
// (when nothing of it is shown: only that a password was typed).
//
// A draft this form never showed or wrote is left alone: one storage hasn't given back yet, or one the
// form can't use now (a comment whose event hasn't loaded). Unused, it goes after DRAFT_LIFE_MS.
export function useKeepDraft(key: string, value: unknown, { quiet = false } = {}): void {
  const owner = useRef(person)
  const [kept] = useState(() => (person ? drafts.get(person, key) : undefined))
  const last = useRef<unknown>(undefined)
  const noted = useRef(false)
  useEffect(() => {
    const who = owner.current
    // Signed out, or someone else signed in (in another tab, say): nothing more is kept for them here.
    if (!who || who !== person) return
    if (value === null || value === undefined) {
      if (last.current !== undefined && last.current !== null) drafts.remove(who, key)
      last.current = null
    } else if (!same(value, last.current)) {
      if (!noted.current && !quiet && kept !== undefined && same(value, kept)) noteRestored()
      noted.current = true
      drafts.set(who, key, value)
      last.current = value
    }
  })
  useEffect(
    () => () => {
      // Gone while its person is still here: saved, cancelled or left. Gone because they are signed out
      // (a session that ran out), it stays for them.
      const wrote = last.current !== undefined && last.current !== null
      if (wrote && owner.current && owner.current === person) drafts.remove(owner.current, key)
      last.current = undefined
    },
    [key],
  )
}
// Equal as data: plain objects and arrays by their contents, anything else (a File, say) by identity.
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]))
  if (isPlain(a) && isPlain(b)) {
    const ka = Object.keys(a)
    return ka.length === Object.keys(b).length && ka.every((k) => same(a[k], b[k]))
  }
  return false
}

const isPlain = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && Object.getPrototypeOf(x) === Object.prototype
