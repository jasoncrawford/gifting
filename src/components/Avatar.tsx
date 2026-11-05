import type { ReactElement } from 'react'
import './Avatar.css'

export type AvatarPerson = { id: string; name: string; photoUrl: string | null }

const COLORS = ['var(--pink)', 'var(--lilac)', 'var(--mint)', 'var(--sky)']

// FNV-1a: the same id always gives the same number.
function hash(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

// Something small on top of the head, so avatars of the same color still differ.
const TOPPERS: ReactElement[] = [
  <path key="bow" d="M24 14c-6-6-12-2-9 2 2 3 7 3 9 0zm0 0c6-6 12-2 9 2-2 3-7 3-9 0z" fill="var(--ribbon)" />,
  <path key="hat" d="M24 4l7 13H17z" fill="var(--butter)" />,
  <path key="tuft" d="M16 16c0-7 6-9 8-9s8 2 8 9c-3-3-13-3-16 0z" fill="var(--ink)" />,
  <path key="curl" d="M15 18c-2-8 4-12 9-12s11 4 9 12c-2-4-16-4-18 0z" fill="var(--ink)" />,
]

// The color a person's avatar is drawn in, for things that should pair with it.
export const avatarColor = (id: string) => COLORS[hash(id) % COLORS.length]

type Props = {
  person: AvatarPerson
  size?: number
  // Set when no text beside the avatar gives the name; otherwise it is decoration.
  alone?: boolean
}

// A photo if there is one, else a friendly drawn face whose color comes from the person's id.
export function Avatar({ person, size = 40, alone = false }: Props) {
  const h = hash(person.id)
  const a11y = alone ? { role: 'img', 'aria-label': person.name } : { 'aria-hidden': true }
  const style = { width: size, height: size }
  if (person.photoUrl) {
    return (
      <span className="avatar" style={style} {...a11y}>
        <img src={person.photoUrl} alt="" width={size} height={size} />
      </span>
    )
  }
  return (
    <span className="avatar" style={style} {...a11y}>
      <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden="true">
        <rect width="48" height="48" fill={avatarColor(person.id)} />
        <path d="M6 48c0-10 8-15 18-15s18 5 18 15z" fill="var(--white)" opacity="0.7" />
        <circle cx="24" cy="25" r="10" fill="var(--white)" opacity="0.92" />
        <circle cx="20" cy="24" r="1.6" fill="var(--ink)" />
        <circle cx="28" cy="24" r="1.6" fill="var(--ink)" />
        <path d="M20 28.5c2 2.5 6 2.5 8 0" fill="none" stroke="var(--ink)" strokeWidth="1.6" strokeLinecap="round" />
        {TOPPERS[(h >>> 2) % TOPPERS.length]}
      </svg>
    </span>
  )
}
