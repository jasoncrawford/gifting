import { avatarColorIndex, avatarInitials } from '../../shared/avatar'
import './Avatar.css'

export type AvatarPerson = { id: string; name: string; photoUrl: string | null }

// In the order shared/avatar.ts gives them.
const COLORS = ['var(--pink)', 'var(--lilac)', 'var(--mint)', 'var(--sky)']

// The color a person's avatar is drawn in, for things that should pair with it.
export const avatarColor = (id: string) => COLORS[avatarColorIndex(id)]

type Props = {
  person: AvatarPerson
  size?: number
  // Set when no text beside the avatar gives the name; otherwise it is decoration.
  alone?: boolean
}

// A photo if there is one, else their initials on a color that comes from the person's id.
export function Avatar({ person, size = 40, alone = false }: Props) {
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
    <span
      className="avatar avatar-initials"
      style={{ ...style, background: avatarColor(person.id), fontSize: Math.round(size * 0.4) }}
      {...a11y}
    >
      {avatarInitials(person.name)}
    </span>
  )
}
