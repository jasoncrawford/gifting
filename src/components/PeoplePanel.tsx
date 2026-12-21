import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, ApiError } from '../lib/api'
import type { EventDetail, Member, PersonRef } from '../lib/events'
import { PHOTO_TYPES, photoProblem, putToSignedUrl } from '../lib/photos'
import { goesByOf, useNames } from '../lib/names'
import { useKeepDraft, useKeptDraft } from '../lib/drafts'
import { useDraft } from '../lib/unsaved'
import { shortNameOf } from '../../shared/names'
import { Avatar } from './Avatar'
import { Button } from './Button'
import { FilePicker } from './FilePicker'
import { FormError } from './FormError'
import { IdeaMenu, type MenuItem } from './IdeaMenu'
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

// Why a toggle can't be changed, for its tooltip.
function lockedWhy(m: Member, isSelf: boolean) {
  if (m.getsGifts !== m.participates) return 'One of these has to stay on. To take someone off the event, remove them.'
  if (!m.participates) return 'They need an email address to take part.'
  return isSelf ? 'To step back, leave the event.' : 'Only the person who made the event can change this.'
}

// Who is on the event: a short list, with the changes the viewer is allowed to make.
export function PeoplePanel({ event, viewerId }: Props) {
  const queryClient = useQueryClient()
  const root = useRef<HTMLElement>(null)
  const [error, setError] = useState<string | null>(null)
  // A name correction or a photo kept from before the page was lost opens again, the list with it.
  const nameKey = `people-name:${event.id}`
  const keptName = useKeptDraft<{ id: string; name: string; goesBy: string }>(nameKey)
  const keptPhoto = useKeptDraft<{ personId: string; file: File }>(photoDraftKey(event.id))
  const [renaming, setRenaming] = useState(() => (keptName && event.members.some((m) => m.person.id === keptName.id && m.canCorrectName) ? keptName : null))
  const [leaving, setLeaving] = useState(false)
  const [photoFor, setPhotoFor] = useState(() => (keptPhoto && event.members.find((m) => m.person.id === keptPhoto.personId && m.canSetPhoto)?.person) || null)
  const [startOpen] = useState(() => !!renaming || !!photoFor)
  // Where focus goes once the list has changed: the control that took the place of the one used.
  const [focusKey, setFocusKey] = useState<string | null>(null)
  const renamed = renaming && event.members.find((m) => m.person.id === renaming.id)?.person
  const nameChanged = !!renaming && !!renamed && (renaming.name !== renamed.name || renaming.goesBy !== goesByOf(renamed))
  useDraft(nameChanged)
  useKeepDraft(nameKey, nameChanged ? renaming : null)

  useEffect(() => {
    if (!focusKey) return
    const found = root.current?.querySelector<HTMLElement>(`[data-focus-key="${focusKey}"]`)
    // A wrapper marks where focus goes; the control inside it takes it.
    const el = found && !found.matches('button, input, [tabindex]') ? found.querySelector<HTMLElement>('button') : found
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

  const toggle = (m: Member, field: 'getsGifts' | 'participates', label: string, enabled: boolean, why: string) => {
    const name = m.person.name
    const on = m[field]
    return (
      <label className={`pp-toggle${on ? ' pp-toggle-on' : ''}`} title={enabled ? undefined : why}>
        <input
          type="checkbox"
          aria-label={`${name} ${label.toLowerCase()}`}
          checked={on}
          disabled={!enabled}
          onChange={(e) => void patch(m.person.id, { [field]: e.target.checked })}
        />
        <span aria-hidden="true">{label}</span>
      </label>
    )
  }

  return (
    <section ref={root} className="people-panel" aria-label="People">
      <details open={startOpen || undefined}>
        <summary>People ({event.members.length})</summary>
        <div className="people-panel-body">
          <ul className="people-panel-list">
            {event.members.map((m) => {
              const isSelf = m.person.id === viewerId
              const can = togglesFor(m, isSelf, event.viewerIsCreator)
              const name = m.person.name
              const items: MenuItem[] = []
              // Anyone taking part can correct a name until the person signs in, and set their photo until
              // they choose one themselves. Your own photo isn't offered here: the server refuses it on this route.
              if (m.canCorrectName) items.push({ label: 'Edit name', onSelect: () => setRenaming({ id: m.person.id, name, goesBy: goesByOf(m.person) }) })
              if (m.canSetPhoto && !isSelf) {
                items.push({ label: m.person.photoUrl ? 'Change photo' : 'Add photo', onSelect: () => setPhotoFor(m.person) })
                if (m.person.photoUrl) items.push({ label: 'Remove photo', onSelect: () => void patch(m.person.id, { photoPath: null }) })
              }
              if (event.viewerIsCreator && !isSelf) items.push({ label: 'Remove from event', onSelect: () => void remove(m.person.id) })
              return (
                <li key={m.person.id} className="pp-row">
                  <Avatar person={m.person} size={36} />
                  {renaming?.id === m.person.id ? (
                    <form
                      className="pp-rename"
                      onSubmit={async (e) => {
                        e.preventDefault()
                        if (renaming.name.trim() && (await patch(m.person.id, { name: renaming.name.trim(), shortName: renaming.goesBy }))) {
                          setRenaming(null)
                          setFocusKey(`menu-${m.person.id}`)
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          setRenaming(null)
                          setFocusKey(`menu-${m.person.id}`)
                        }
                      }}
                    >
                      <label>
                        <span className="pp-rename-label">
                          Name<span className="visually-hidden"> for {name}</span>
                        </span>
                        <input value={renaming.name} onChange={(e) => setRenaming({ ...renaming, name: e.target.value })} autoFocus />
                      </label>
                      <label className="pp-rename-short">
                        <span className="pp-rename-label">Goes by</span>
                        <input
                          value={renaming.goesBy}
                          placeholder={shortNameOf(renaming.name, null)}
                          onChange={(e) => setRenaming({ ...renaming, goesBy: e.target.value })}
                        />
                      </label>
                      <div className="pp-rename-actions">
                        <Button type="submit" variant="secondary">
                          Save name
                        </Button>
                        <Button variant="quiet" onClick={() => setRenaming(null)}>
                          Cancel
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <span className="pp-name" tabIndex={-1} data-focus-key={`person-${m.person.id}`}>
                        {name}
                        {isSelf && <span className="pp-you"> (you)</span>}
                      </span>
                      <div className="pp-toggles">
                        {toggle(m, 'getsGifts', 'Gets gifts', can.gets, lockedWhy(m, isSelf))}
                        {toggle(m, 'participates', 'Participates', can.participates, lockedWhy(m, isSelf))}
                      </div>
                      <span className="pp-menu" data-focus-key={`menu-${m.person.id}`}>
                        <IdeaMenu title={name} items={items} />
                      </span>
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
                  <li key={removed.person.id} className="pp-row pp-row-removed">
                    <Avatar person={removed.person} size={36} />
                    <span className="pp-name">{removed.person.name}</span>
                    <Button
                      variant="secondary"
                      className="pp-add-back"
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
          <div className="people-panel-foot">
            <Button variant="quiet" data-focus-key="leave" onClick={() => setLeaving(true)}>
              Leave this event
            </Button>
          </div>
        </div>
      </details>
      {photoFor && (
        <PhotoDialog
          eventId={event.id}
          person={photoFor}
          onSaved={() => run(async () => {})}
          onClose={() => {
            setFocusKey(`menu-${photoFor.id}`)
            setPhotoFor(null)
          }}
        />
      )}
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

const photoDraftKey = (eventId: string) => `people-photo:${eventId}`

// Adds or changes the photo of someone who hasn't signed in, such as a child who only gets gifts.
// It is stored as theirs, so once they sign in it is theirs to change.
function PhotoDialog({ eventId, person, onSaved, onClose }: { eventId: string; person: PersonRef; onSaved: () => Promise<unknown>; onClose: () => void }) {
  const name = useNames()(person)
  const title = useId()
  const kept = useKeptDraft<{ personId: string; file: File }>(photoDraftKey(eventId))
  const [file, setFile] = useState<File | null>(kept?.personId === person.id ? kept.file : null)
  const [preview, setPreview] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useDraft(file !== null)
  useKeepDraft(photoDraftKey(eventId), file ? { personId: person.id, file } : null)

  useEffect(() => {
    if (!file) return setPreview(null)
    const url = URL.createObjectURL(file)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  function choose(next: File | null) {
    setFile(next)
    setError(next ? photoProblem(next, 0) : null)
  }

  async function save() {
    if (!file) return
    setBusy(true)
    setError(null)
    try {
      const base = `/api/events/${eventId}/members/${person.id}`
      const up = await api<{ uploadUrl: string; path: string }>(`${base}/photo`, { method: 'POST', json: { contentType: file.type } })
      await putToSignedUrl(up.uploadUrl, file)
      await api(base, { method: 'PATCH', json: { photoPath: up.path } })
    } catch (err) {
      setError(failure(err))
      setBusy(false)
      return
    }
    await onSaved()
    onClose()
  }

  return (
    <Modal labelledBy={title} onClose={onClose}>
      <h2 id={title}>{person.photoUrl ? 'Change' : 'Add'} a photo of {name}</h2>
      <p>Until {name} picks their own photo, anyone taking part can set this one.</p>
      <div className="pp-photo">
        <Avatar person={{ ...person, photoUrl: preview ?? person.photoUrl }} size={64} />
        <FilePicker label="Choose a photo" accept={PHOTO_TYPES.join(',')} file={file} onChange={choose} />
      </div>
      <FormError>{error}</FormError>
      <div className="modal-actions">
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button busy={busy} disabled={!file || !!error} onClick={() => void save()}>
          Save photo
        </Button>
      </div>
    </Modal>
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
