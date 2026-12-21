import { describe, expect, it } from 'vitest'
import { fromStorable, toStorable } from '../../src/lib/keptFiles.js'

describe('toStorable and fromStorable', () => {
  it('turn the files in a draft into bytes, and back into the same files', async () => {
    const photo = new File([new Uint8Array([1, 2, 3])], 'green.png', { type: 'image/png', lastModified: 42 })
    const draft = { text: 'Half of a thought', tags: ['a'], photos: [{ key: 'k', file: photo }], none: null }

    const stored = await toStorable(draft)
    expect(JSON.stringify(stored)).not.toContain('green.png"}') // no File left in it
    expect(stored).not.toBe(draft)
    expect(((stored as typeof draft).photos[0].file as unknown) instanceof File).toBe(false)

    const back = fromStorable(stored) as typeof draft
    expect(back.text).toBe('Half of a thought')
    expect(back.tags).toEqual(['a'])
    expect(back.none).toBeNull()
    const file = back.photos[0].file
    expect(file).toBeInstanceOf(File)
    expect(file.name).toBe('green.png')
    expect(file.type).toBe('image/png')
    expect(file.lastModified).toBe(42)
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3])
  })

  it('leave plain values as they are', async () => {
    expect(await toStorable('text')).toBe('text')
    expect(fromStorable(true)).toBe(true)
    expect(fromStorable({ a: [1, { b: 'c' }] })).toEqual({ a: [1, { b: 'c' }] })
  })
})
