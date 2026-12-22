import { useRef } from 'react'
import type { EventView, GroupIdea } from '../lib/events'
import type { Actions } from '../lib/ideaActions'
import { NEXT } from '../lib/ideaActions'
import { useRefocus } from '../lib/refocus'
import { IdeaRow } from './IdeaRow'
import { InlineAdd } from './InlineAdd'
import { useNames } from '../lib/names'
import { PersonBand } from './PersonBand'
import { SortableList } from './SortableList'
import './RecipientCard.css'

type Props = {
  recipient: EventView['recipients'][number]
  // Names for whoever may have suggested something.
  nameOf: (personId: string) => string
  actions: Actions
  readOnly: boolean
}

// Everything the group has for one person, under a band of their wrapping paper.
export function RecipientCard({ recipient, nameOf, actions, readOnly }: Props) {
  const { person, ideas } = recipient
  const name = useNames()(person)
  const input = useRef<HTMLInputElement>(null)
  const inputId = `add-for-${person.id}`
  const titleId = `card-${person.id}`
  const focusInput = () => input.current?.focus()
  const refocus = useRefocus()

  return (
    <article className="list-card" aria-labelledby={titleId}>
      <PersonBand person={person} headingId={titleId} />
      <div className="list-card-body">
        {/* An empty list that can be added to is just the box for adding: it says enough on its own. */}
        {ideas.length === 0 ? (
          readOnly && <p className="list-card-empty">No ideas for {name}.</p>
        ) : (
          <SortableList<GroupIdea>
            items={ideas}
            label={`Ideas for ${name}`}
            readOnly={readOnly}
            onMove={(id, to, order) => actions.move({ recipientId: person.id }, id, to, order)}
            renderRow={(idea, handle) => (
              <IdeaRow
                idea={idea}
                recipientName={name}
                suggester={nameOf(idea.suggestedBy)}
                handle={handle}
                readOnly={readOnly}
                onCycle={() => {
                  // The row may move; keep the keyboard on its button.
                  refocus(`[data-idea-id="${idea.id}"] [data-focus-target]`)
                  actions.decide(idea, NEXT[idea.decision])
                }}
                onRename={(title) => actions.rename(idea.id, title)}
                onDeleted={focusInput}
                onGone={() => void actions.refresh()}
              />
            )}
          />
        )}
        {!readOnly && <InlineAdd ref={input} id={inputId} label={`Add an idea for ${name}`} onAdd={(title, token) => actions.add(person.id, title, token)} />}
      </div>
    </article>
  )
}
