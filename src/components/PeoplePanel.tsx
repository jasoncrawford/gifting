import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, ApiError } from '../lib/api'
import type { EventDetail, Member } from '../lib/events'
import { Button } from './Button'
import { FormError } from './FormError'
import './PeoplePanel.css'

type Props = {
  event: EventDetail
  viewerId: string
}

const failure = (err: unknown) => (err instanceof ApiError && err.status < 500 ? err.message : "That didn't work. Try again.")

// Only the controls that can work for this viewer are shown. The server decides what is allowed, so
// anything it refuses still gets its message.
function togglesFor(m: Member, isSelf: boolean, viewerIsCreator: boolean) {
  return {
    // The last of the two can't be turned off: removing someone is a separate act.
    gets: m.getsGifts ? m.participates : true,
    // Only the creator turns someone else off, and stepping back yourself isn't offered here.
    participates: m.participates ? m.getsGifts && viewerIsCreator && !isSelf : m.emailKnown,
  }
}

// Who is on the event: a short list, with the changes the viewer is allowed to make.
export function PeoplePanel({ event, viewerId }: Props) {
  const queryClient = useQueryClient()
  const [error, setError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)

  async function run(work: () => Promise<unknown>) {
    setError(null)
    try {
      await work()
      await queryClient.invalidateQueries({ queryKey: ['event', event.id] })
      await queryClient.invalidateQueries({ queryKey: ['events'] })
    } catch (err) {
      setError(failure(err))
      return false
    }
    return true
  }

  const patch = (personId: string, json: object) => run(() => api(`/api/events/${event.id}/members/${personId}`, { method: 'PATCH', json }))

  return (
    <section className="people-panel" aria-label="People">
      <details>
        <summary>People ({event.members.length})</summary>
        <div className="people-panel-body">
          <ul className="people-panel-list">
            {event.members.map((m) => {
              const isSelf = m.person.id === viewerId
              const can = togglesFor(m, isSelf, event.viewerIsCreator)
              const name = m.person.name
              return (
                <li key={m.person.id} className="people-panel-row">
                  {renaming?.id === m.person.id ? (
                    <form
                      className="people-panel-rename"
                      onSubmit={async (e) => {
                        e.preventDefault()
                        if (renaming.name.trim() && (await patch(m.person.id, { name: renaming.name.trim() }))) setRenaming(null)
                      }}
                    >
                      <label>
                        <span className="visually-hidden">Name for {name}</span>
                        <input value={renaming.name} onChange={(e) => setRenaming({ id: renaming.id, name: e.target.value })} autoFocus />
                      </label>
                      <Button type="submit" variant="secondary">
                        Save name
                      </Button>
                      <Button variant="quiet" onClick={() => setRenaming(null)}>
                        Cancel
                      </Button>
                    </form>
                  ) : (
                    <>
                      <span className="people-panel-name">
                        {name}
                        {isSelf && ' (you)'}
                      </span>
                      <div className="people-panel-controls">
                        {can.gets && (
                          <label className="people-panel-toggle">
                            <input
                              type="checkbox"
                              aria-label={`${name} gets gifts`}
                              checked={m.getsGifts}
                              onChange={(e) => void patch(m.person.id, { getsGifts: e.target.checked })}
                            />
                            <span>Gets gifts</span>
                          </label>
                        )}
                        {can.participates && (
                          <label className="people-panel-toggle">
                            <input
                              type="checkbox"
                              aria-label={`${name} participates`}
                              checked={m.participates}
                              onChange={(e) => void patch(m.person.id, { participates: e.target.checked })}
                            />
                            <span>Participates</span>
                          </label>
                        )}
                        {m.canCorrectName && (
                          <Button variant="quiet" aria-label={`Correct name for ${name}`} onClick={() => setRenaming({ id: m.person.id, name })}>
                            Correct name
                          </Button>
                        )}
                        {event.viewerIsCreator && !isSelf && (
                          <Button
                            variant="quiet"
                            aria-label={`Remove ${name}`}
                            onClick={() => void run(() => api(`/api/events/${event.id}/members/${m.person.id}`, { method: 'DELETE' }))}
                          >
                            Remove
                          </Button>
                        )}
                      </div>
                    </>
                  )}
                </li>
              )
            })}
          </ul>

          {event.removedMembers.length > 0 && (
            <div className="people-panel-removed">
              <h3>Removed</h3>
              <ul className="people-panel-list">
                {event.removedMembers.map(({ person }) => (
                  <li key={person.id} className="people-panel-row">
                    <span className="people-panel-name">{person.name}</span>
                    <Button
                      variant="quiet"
                      aria-label={`Add back ${person.name}`}
                      onClick={() => void run(() => api(`/api/events/${event.id}/members`, { method: 'POST', json: { personId: person.id } }))}
                    >
                      Add back
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <FormError>{error}</FormError>
        </div>
      </details>
    </section>
  )
}
