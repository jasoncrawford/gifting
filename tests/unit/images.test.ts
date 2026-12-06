import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { toSrgb } from '../../server/images.js'

// A small image of one sRGB color: stored as is, or converted into a color profile and tagged with it.
async function swatch(format: 'jpeg' | 'png' | 'webp', rgb: [number, number, number], profile?: 'p3', size = { width: 8, height: 8 }) {
  let img = sharp({ create: { ...size, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } } })
  if (profile) img = img.withIccProfile(profile)
  return new Uint8Array(await img[format]().toBuffer())
}

// The values as stored, without sharp applying the profile on the way out.
async function pixel(bytes: Uint8Array) {
  const { data } = await sharp(bytes).keepIccProfile().raw().toBuffer({ resolveWithObject: true })
  return [data[0], data[1], data[2]]
}

describe('toSrgb', () => {
  it('redoes a photo with a non-sRGB profile so its colors survive viewers that ignore profiles', async () => {
    // Stored in Display P3, the red's raw values are off from what it is; only its profile says so.
    const intended = [200, 60, 60]
    const p3 = await swatch('png', intended as [number, number, number], 'p3')
    const raw = await pixel(p3)
    expect(Math.max(...raw.map((v, i) => Math.abs(v - intended[i])))).toBeGreaterThan(10)
    const redone = await toSrgb(p3, 'image/png')
    expect(redone).not.toBeNull()
    const meta = await sharp(redone!).metadata()
    expect(meta.format).toBe('png')
    expect(meta.icc).toBeUndefined()
    const got = await pixel(redone!)
    got.forEach((v, i) => expect(Math.abs(v - intended[i])).toBeLessThanOrEqual(3))
  })

  it('keeps the format: JPEG stays JPEG and WebP stays WebP', async () => {
    for (const [format, type] of [['jpeg', 'image/jpeg'], ['webp', 'image/webp']] as const) {
      const redone = await toSrgb(await swatch(format, [120, 140, 90], 'p3'), type)
      expect((await sharp(redone!).metadata()).format).toBe(format)
    }
  })

  it('bakes in the EXIF orientation, since the redone photo carries no metadata', async () => {
    const tall = await sharp(await swatch('jpeg', [90, 90, 90], 'p3', { width: 4, height: 10 })).withMetadata({ orientation: 6 }).jpeg().toBuffer()
    const redone = await toSrgb(new Uint8Array(tall), 'image/jpeg')
    const meta = await sharp(redone!).metadata()
    expect([meta.width, meta.height, meta.orientation]).toEqual([10, 4, undefined])
  })

  it('leaves alone photos without a profile, GIFs, and bytes that are not an image', async () => {
    expect(await toSrgb(await swatch('png', [200, 60, 60]), 'image/png')).toBeNull()
    const gif = new Uint8Array(await sharp({ create: { width: 2, height: 2, channels: 3, background: '#c33' } }).gif().toBuffer())
    expect(await toSrgb(gif, 'image/gif')).toBeNull()
    expect(await toSrgb(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), 'image/png')).toBeNull()
  })
})
