// How a person's avatar is drawn when they have no photo, shared by the app and email so a person
// looks the same in both.

// FNV-1a: the same id always gives the same number.
export function avatarHash(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

// The avatar colors, in order: pink, lilac, mint, sky.
export const AVATAR_COLOR_COUNT = 4

// Which of the avatar colors a person is drawn in.
export const avatarColorIndex = (id: string): number => avatarHash(id) % AVATAR_COLOR_COUNT
