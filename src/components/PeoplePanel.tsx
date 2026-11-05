import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, ApiError } from '../lib/api'
import type { EventDetail, Member } from '../lib/events'
import { Button } from './Button'
import { FormError } from './FormError'
import { Modal } from './Modal'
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
  const root = useRef<HTMLElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  const [leaving, setLeaving] = useState(false)
  // Where focus goes once the list has changed: the control that took the place of the one used.
  const [focusKey, setFocusKey] = useState<string | null>(null)

  useEffect(() => {
    if (!focusKey) return
    const el = root.current?.querySelector<HTMLElement>(`[data-focus-key="${focusKey}"]`)
    if (el) {
      el.focus()
      setFocusKey(null)
    }
  }, [focusKey, event])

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

  async function remove(personId: string) {
    if (await run(() => api(`/api/events/${event.id}/members/${personId}`, { method: 'DELETE' }))) setFocusKey(`add-back-${personId}`)
  }

  async function addBack({ person, getsGifts, participates }: EventDetail['removedMembers'][number]) {
    // As they were when they left.
    if (await run(() => api(`/api/events/${event.id}/members`, { method: 'POST', json: { personId: person.id, getsGifts, participates } })))
      setFocusKey(`person-${person.id}`)
  }

  return (
    <section ref={root} className="people-panel" aria-label="People">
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
                        if (renaming.name.trim() && (await patch(m.person.id, { name: renaming.name.trim() }))) {
                          setRenaming(null)
                          setFocusKey(`correct-${m.person.id}`)
                        }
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
                      <span className="people-panel-name" tabIndex={-1} data-focus-key={`person-${m.person.id}`}>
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
                          <Button variant="quiet" aria-label={`Correct name for ${name}`} data-focus-key={`correct-${m.person.id}`} onClick={() => setRenaming({ id: m.person.id, name })}>
                            Correct name
                          </Button>
                        )}
                        {event.viewerIsCreator && !isSelf && (
                          <Button variant="quiet" aria-label={`Remove ${name}`} onClick={() => void remove(m.person.id)}>
                            Remove
                          </Button>
                        )}
                        {isSelf && (
                          <Button variant="quiet" data-focus-key="leave" onClick={() => setLeaving(true)}>
                            Leave this event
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
                {event.removedMembers.map((removed) => (
                  <li key={removed.person.id} className="people-panel-row">
                    <span className="people-panel-name">{removed.person.name}</span>
                    <Button
                      variant="quiet"
                      aria-label={`Add back ${removed.person.name}`}
                      data-focus-key={`add-back-${removed.person.id}`}
                      onClick={() => void addBack(removed)}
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
      {leaving && (
        <LeaveDialog
          event={event}
          viewerId={viewerId}
          onClose={() => {
            setLeaving(false)
            setFocusKey('leave')
          }}
        />
      )}
    </section>
  )
}

// Asks before the viewer steps off the event, and takes them home once they have.
function LeaveDialog({ event, viewerId, onClose }: { event: EventDetail; viewerId: string; onClose: () => void }) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const title = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function leave() {
    setBusy(true)
    setError(null)
    try {
      await api(`/api/events/${event.id}/members/${viewerId}`, { method: 'PATCH', json: { getsGifts: false, participates: false } })
    } catch (err) {
      setError(failure(err))
      setBusy(false)
      return
    }
    // What was cached about this event is no longer theirs to see.
    queryClient.removeQueries({ queryKey: ['event', event.id] })
    await queryClient.invalidateQueries({ queryKey: ['events'] })
    navigate('/')
  }

  return (
    <Modal labelledBy={title} onClose={onClose}>
      <h2 id={title}>Leave this event?</h2>
      <p>
        {event.viewerIsCreator
          ? 'You made this event, so it will be handed over to whoever has been taking part the longest. You will stop seeing it, and someone on it can add you back later.'
          : 'You will stop seeing this event, and someone on it can add you back later.'}
      </p>
      <FormError>{error}</FormError>
      <div className="modal-actions">
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button busy={busy} onClick={() => void leave()}>
          Leave event
        </Button>
      </div>
    </Modal>
  )
}
