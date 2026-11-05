import type { Taggable } from '../lib/idea'
import './MentionMenu.css'

type Props = {
  id: string
  people: Taggable[]
  activeId: string | undefined
  // Why this person can't be tagged here.
  reason: (name: string) => string
  onPick: (person: Taggable) => void
}

export const optionId = (listId: string, personId: string) => `${listId}-${personId}`

// The people an @ can name. Someone who can't be tagged is struck through with the reason, and can't be chosen.
export function MentionMenu({ id, people, activeId, reason, onPick }: Props) {
  return (
    <ul className="mention-menu" id={id} role="listbox" aria-label="People to tag" tabIndex={0}>
      {people.map((p) => (
        <li
          key={p.id}
          id={optionId(id, p.id)}
          role="option"
          aria-selected={p.id === activeId}
          aria-disabled={p.blocked || undefined}
          className={['mention-option', p.blocked && 'mention-blocked', p.id === activeId && 'mention-active'].filter(Boolean).join(' ')}
          // Keep the cursor in the text box.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => !p.blocked && onPick(p)}
        >
          <span className="mention-name">{p.name}</span>
          {p.blocked && <span className="mention-reason">{reason(p.name)}</span>}
        </li>
      ))}
    </ul>
  )
}
