import type { CSSProperties } from 'react'
import { useRef } from 'react'
import type { EventView, GroupIdea } from '../lib/events'
import type { Actions } from '../lib/ideaActions'
import { NEXT } from '../lib/ideaActions'
import { paperForId, ribbonFor } from '../lib/paper'
import { useRefocus } from '../lib/refocus'
import { Avatar } from './Avatar'
import { IdeaRow } from './IdeaRow'
import { InlineAdd } from './InlineAdd'
import { Paper } from './Paper'
import { SortableList } from './SortableList'
import './RecipientCard.css'

type Props = {
  recipient: EventView['recipients'][number]
  // Names for whoever may have suggested something.
  nameOf: (personId: string) => string
  actions: Actions
  readOnly: boolean
}

// Everything the group has for one person, under a band of wrapping paper with their name on it.
export function RecipientCard({ recipient, nameOf, actions, readOnly }: Props) {
  const { person, ideas } = recipient
  const input = useRef<HTMLInputElement>(null)
  const inputId = `add-for-${person.id}`
  const titleId = `card-${person.id}`
  const style = { '--card-ribbon': ribbonFor(person.id).ribbon } as CSSProperties
  const focusInput = () => input.current?.focus()
  const refocus = useRefocus()

  return (
    <article className="recipient-card" aria-labelledby={titleId}>
      <Paper pattern={paperForId(person.id)} className="recipient-band">
        <span className="recipient-ribbon" style={style} aria-hidden="true" />
        <div className="recipient-band-inner">
          <div className="recipient-name">
            <Avatar person={person} size={44} />
            <h3 id={titleId}>{person.name}</h3>
          </div>
        </div>
      </Paper>
      <div className="recipient-body">
        {ideas.length === 0 ? (
          <p className="recipient-empty">
            {readOnly ? (
              `No ideas for ${person.name}.`
            ) : (
              <>
                No ideas for {person.name} yet.{' '}
                <button type="button" className="link-button" onClick={focusInput}>
                  Add the first one.
                </button>
              </>
            )}
          </p>
        ) : (
          <SortableList<GroupIdea>
            items={ideas}
            label={`Ideas for ${person.name}`}
            readOnly={readOnly}
            onMove={(id, to, order) => actions.move({ recipientId: person.id }, id, to, order)}
            renderRow={(idea, handle) => (
              <IdeaRow
                idea={idea}
                recipientName={person.name}
                suggester={nameOf(idea.suggestedBy)}
                handle={handle}
                readOnly={readOnly}
                onCycle={() => {
                  // The row may move; keep the keyboard on its button.
                  refocus(`[data-idea-id="${idea.id}"] [data-focus-target]`)
                  actions.decide(idea, NEXT[idea.decision])
                }}
                onDeleted={focusInput}
              />
            )}
          />
        )}
        {!readOnly && <InlineAdd ref={input} id={inputId} label={`Add an idea for ${person.name}`} onAdd={(title) => actions.add(person.id, title)} />}
      </div>
    </article>
  )
}
