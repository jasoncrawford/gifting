import sharp, { type Sharp } from 'sharp'

const ENCODERS: Record<string, (img: Sharp) => Sharp> = {
  'image/jpeg': (img) => img.jpeg({ quality: 90 }),
  'image/png': (img) => img.png(),
  'image/webp': (img) => img.webp({ quality: 90 }),
}

// The photo redone in plain sRGB, or null if it already is (or can't be redone). A photo carrying
// its own color profile, such as an HDR one from a phone, looks right only in apps that apply the
// profile; browsers and mail clients often show it washed out. Redoing it bakes the profile and
// the EXIF orientation into the pixels, and drops the rest of the metadata. GIFs, animations and
// anything that won't decode are left as they are.
export async function toSrgb(bytes: Uint8Array, contentType: string): Promise<Buffer | null> {
  const encode = ENCODERS[contentType]
  if (!encode) return null
  try {
    const meta = await sharp(bytes).metadata()
    if (!meta.icc || (meta.pages ?? 1) > 1) return null
    return await encode(sharp(bytes).rotate().toColorspace('srgb')).toBuffer()
  } catch {
    return null
  }
}
