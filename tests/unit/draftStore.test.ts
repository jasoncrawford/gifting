import { describe, expect, it } from 'vitest'
import { DRAFT_LIFE_MS, DraftStore, type Kept, type KeptBackend } from '../../src/lib/draftStore.js'

// A backend in memory, recording what reached it.
function memory(start: Kept[] = []) {
  const rows = new Map(start.map((k) => [`${k.person}|${k.key}`, k]))
  const backend: KeptBackend = {
    all: async () => [...rows.values()],
    put: (k) => void rows.set(`${k.person}|${k.key}`, k),
    remove: (person, key) => void rows.delete(`${person}|${key}`),
    removeWhere: (drop) => {
      for (const [k, row] of rows) if (drop(row.person)) rows.delete(k)
    },
  }
  return { backend, rows }
}

const DAY = 24 * 60 * 60 * 1000

describe('DraftStore', () => {
  it('keeps a draft for a person and key, and gives it back after loading again', async () => {
    const { backend } = memory()
    const store = new DraftStore(backend, () => 1000)
    await store.load()
    store.signedIn('ann')
    store.set('ann', 'comment:1', { text: 'Half of a thought' })
    expect(store.get('ann', 'comment:1')).toEqual({ text: 'Half of a thought' })

    const again = new DraftStore(backend, () => 2000)
    await again.load()
    again.signedIn('ann')
    expect(again.get('ann', 'comment:1')).toEqual({ text: 'Half of a thought' })
  })

  it("never gives one person's draft to another", async () => {
    const { backend } = memory()
    const store = new DraftStore(backend, () => 1000)
    await store.load()
    store.set('ann', 'comment:1', { text: 'Mine' })
    expect(store.get('bob', 'comment:1')).toBeUndefined()
  })

  it('drops a removed draft, and every draft of a person who signs out', async () => {
    const { backend, rows } = memory()
    const store = new DraftStore(backend, () => 1000)
    await store.load()
    store.set('ann', 'a', 1)
    store.set('ann', 'b', 2)
    store.remove('ann', 'a')
    expect(store.get('ann', 'a')).toBeUndefined()
    expect(rows.size).toBe(1)
    store.removeAllOf('ann')
    expect(store.get('ann', 'b')).toBeUndefined()
    expect(rows.size).toBe(0)
  })

  it("drops everyone else's drafts when someone signs in, before or after loading", async () => {
    const { backend, rows } = memory([
      { person: 'ann', key: 'a', value: 1, at: 1000 },
      { person: 'bob', key: 'b', value: 2, at: 1000 },
    ])
    const store = new DraftStore(backend, () => 1000)
    // The session is often known before the drafts have been read.
    store.signedIn('bob')
    await store.load()
    expect(store.get('ann', 'a')).toBeUndefined()
    expect(store.get('bob', 'b')).toBe(2)
    expect([...rows.keys()]).toEqual(['bob|b'])

    store.set('bob', 'c', 3)
    store.signedIn('ann')
    expect(store.get('bob', 'c')).toBeUndefined()
    expect(rows.size).toBe(0)
  })

  it('keeps every draft while nobody is signed in (a session that ran out)', async () => {
    const { backend, rows } = memory([{ person: 'ann', key: 'a', value: 1, at: 1000 }])
    const store = new DraftStore(backend, () => 1000)
    store.signedIn(null)
    await store.load()
    expect(store.get('ann', 'a')).toBe(1)
    expect(rows.size).toBe(1)
  })

  it('drops drafts not changed for a week', async () => {
    const { backend, rows } = memory([
      { person: 'ann', key: 'old', value: 1, at: 0 },
      { person: 'ann', key: 'new', value: 2, at: 2 * DAY },
    ])
    expect(DRAFT_LIFE_MS).toBe(7 * DAY)
    const store = new DraftStore(backend, () => 7 * DAY + 1)
    await store.load()
    expect(store.get('ann', 'old')).toBeUndefined()
    expect(store.get('ann', 'new')).toBe(2)
    expect([...rows.keys()]).toEqual(['ann|new'])
  })

  it("starts empty, without failing, when the browser's storage can't be read", async () => {
    const store = new DraftStore({ all: () => Promise.reject(new Error('no storage')), put: () => {}, remove: () => {}, removeWhere: () => {} }, () => 0)
    await store.load()
    store.set('ann', 'a', 1)
    expect(store.get('ann', 'a')).toBe(1)
  })

  it('keeps drafts set while loading, over older ones read from storage', async () => {
    let finish!: (rows: Kept[]) => void
    const store = new DraftStore({ all: () => new Promise((r) => (finish = r)), put: () => {}, remove: () => {}, removeWhere: () => {} }, () => 5)
    const loading = store.load()
    store.set('ann', 'a', 'new')
    finish([{ person: 'ann', key: 'a', value: 'old', at: 1 }])
    await loading
    expect(store.get('ann', 'a')).toBe('new')
  })

  it("drops a person's stored drafts on signing out, even ones this page never read", async () => {
    let finish!: (rows: Kept[]) => void
    const { backend, rows } = memory([{ person: 'ann', key: 'a', value: 1, at: 1 }])
    const store = new DraftStore({ ...backend, all: () => new Promise((r) => (finish = r)) }, () => 5)
    store.signedIn('ann')
    // Storage was slow, so the page went on without it, and she signs out.
    const loading = store.load()
    store.removeAllOf('ann')
    store.signedIn(null)
    expect(rows.size).toBe(0)
    // What was read late doesn't bring her drafts back.
    finish([{ person: 'ann', key: 'a', value: 1, at: 1 }])
    await loading
    expect(store.get('ann', 'a')).toBeUndefined()
  })

  it("drops everyone else's stored drafts when someone signs in, even ones this page never read", async () => {
    const { backend, rows } = memory([{ person: 'ann', key: 'a', value: 1, at: 1 }])
    const store = new DraftStore(backend, () => 5)
    store.signedIn('bob')
    expect(rows.size).toBe(0)
  })
})
