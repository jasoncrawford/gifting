import { useRef } from 'react'
import { Link } from 'react-router-dom'
import type { OwnIdea } from '../lib/events'
import type { Actions } from '../lib/ideaActions'
import { useRefocus } from '../lib/refocus'
import type { AvatarPerson } from './Avatar'
import { IdeaMenu } from './IdeaMenu'
import { rowClass } from './IdeaRow'
import { InlineAdd } from './InlineAdd'
import { Paper } from './Paper'
import { PersonBand } from './PersonBand'
import { SortableList } from './SortableList'
import './WishList.css'

type Props = {
  ideas: OwnIdea[]
  person: AvatarPerson
  actions: Actions
  readOnly: boolean
}

// The viewer's own ideas, and nothing about what the group does with them.
export function WishList({ ideas, person, actions, readOnly }: Props) {
  const input = useRef<HTMLInputElement>(null)
  const focusInput = () => input.current?.focus()
  const refocus = useRefocus()

  return (
    <section className="event-section" aria-labelledby="wish-title">
      <h2 id="wish-title">Your wish list</h2>
      <div className="list-card">
        <PersonBand person={person} />
        <div className="list-card-body">
          {ideas.length === 0 ? (
            <p className="list-card-empty">
              {readOnly ? 'There were no ideas on your wish list.' : "Add things you'd love. Only the group sees them, and you won't see what they do with them."}
            </p>
          ) : (
            <SortableList<OwnIdea & { sunk: boolean }>
              items={ideas.map((i) => ({ ...i, sunk: i.withdrawn }))}
              label="Your ideas"
              readOnly={readOnly}
              onMove={(id, to, order) => actions.move('wish', id, to, order)}
              renderRow={(idea, handle) => (
                <div className={rowClass(idea.withdrawn, handle)} data-idea-id={idea.id}>
                  {handle !== null && <div className="list-row-grip">{handle}</div>}
                  <Link to={`/ideas/${idea.id}`} className="list-row-title">
                    {idea.title}
                  </Link>
                  {idea.withdrawn && (
                    <div className="list-row-meta">
                      <span className="tag tag-mind">You changed your mind</span>
                    </div>
                  )}
                  <div className="list-row-menu">
                    {!readOnly && (
                      <IdeaMenu
                        title={idea.title}
                        items={[
                          {
                            label: idea.withdrawn ? 'Put it back' : 'I changed my mind',
                            // The row moves to the other end; keep the keyboard on its menu.
                            onSelect: () => {
                              refocus(`[data-idea-id="${idea.id}"] [data-focus-target]`)
                              actions.setWithdrawn(idea.id, !idea.withdrawn)
                            },
                          },
                        ]}
                        remove={{ variant: 'recipient', ideaId: idea.id, onDeleted: focusInput }}
                      />
                    )}
                  </div>
                </div>
              )}
            />
          )}
          {!readOnly && <InlineAdd ref={input} id="add-for-yourself" label="Add an idea for yourself" onAdd={(title) => actions.add(person.id, title)} />}
        </div>
        <Paper pattern="confetti" className="wrapped">
          <div className="wrapped-inner">
            <span className="wrapped-ribbon" aria-hidden="true" />
            <svg className="wrapped-bow" aria-hidden="true" width="90" height="52" viewBox="0 0 120 70">
              <path d="M60 42C40 4 4 4 10 30c3 18 30 18 50 12z" fill="var(--pine)" />
              <path d="M60 42c20-38 56-38 50-12-3 18-30 18-50 12z" fill="var(--pine)" />
              <rect x="49" y="30" width="22" height="22" rx="7" fill="var(--deep-pine)" />
            </svg>
            <p className="wrapped-text">Everything else about your gifts is under wraps.</p>
          </div>
        </Paper>
      </div>
    </section>
  )
}
