import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useRef, useState } from 'react'
import { api, ApiError } from '../lib/api'
import { useKeptDraft } from '../lib/drafts'
import { contactsQuery } from '../lib/events'
import { Button } from './Button'
import { FormError } from './FormError'
import { Modal } from './Modal'
import { PersonForm, entryBody, type PersonEntry, type PersonFormHandle } from './PeopleList'
import './InviteDialog.css'

type Props = {
  eventId: string
  // Everyone already on the event: they aren't offered again, and a repeated name is questioned.
  members: { id: string; name: string }[]
  onClose: () => void
}

// Where the person half-entered in the dialog is kept until they are added.
const draftKey = (eventId: string) => `invite:${eventId}`

// Whether someone was half-entered in the dialog before the page was lost: if so, it starts open.
export function useKeptInvite(eventId: string): boolean {
  return useKeptDraft(draftKey(eventId)) !== undefined
}

// What happened for someone just added, in a few words.
function outcome(e: PersonEntry) {
  if (e.participates) return `${e.name} is on the event. We've emailed them an invitation.`
  return `${e.name} is on the event and gets gifts.`
}

// Adds people to an existing event, one at a time. Each is saved the moment they're added, so
// there's only one thing to press, and the dialog says so before it's closed.
export function InviteDialog({ eventId, members, onClose }: Props) {
  const queryClient = useQueryClient()
  const title = useId()
  const contacts = useQuery(contactsQuery)
  const form = useRef<PersonFormHandle>(null)
  const [added, setAdded] = useState<PersonEntry[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const memberIds = new Set(members.map((m) => m.id))
  const taken = [...members.map((m) => m.name), ...added.map((e) => e.name)]
  const offered = (contacts.data?.contacts ?? []).filter((c) => !memberIds.has(c.personId) && !added.some((e) => e.personId === c.personId))

  async function submit() {
    if (busy) return
    const entry = form.current?.read()
    if (!entry) return
    setBusy(true)
    setError(null)
    try {
      await api(`/api/events/${eventId}/members`, { method: 'POST', json: entryBody(entry) })
    } catch (err) {
      // What was typed stays, so it can be fixed and tried again.
      setError(err instanceof ApiError && err.status < 500 ? err.message : "That didn't work. Try again.")
      setBusy(false)
      return
    }
    setAdded((list) => [...list, entry])
    setBusy(false)
    form.current?.clear()
    // The page behind catches up now, not once the dialog is closed.
    void queryClient.invalidateQueries({ queryKey: ['event', eventId] })
    void queryClient.invalidateQueries({ queryKey: ['contacts'] })
  }

  return (
    <Modal labelledBy={title} onClose={onClose}>
      <h2 id={title}>Invite someone</h2>
      <div className="invite-added" aria-live="polite">
        {added.length > 0 && (
          <ul aria-label="Added">
            {added.map((e) => (
              <li key={e.key}>
                <span className="invite-added-check" aria-hidden="true">
                  ✓
                </span>
                {outcome(e)}
              </li>
            ))}
          </ul>
        )}
      </div>
      {added.length > 0 && <p className="invite-another">Add someone else, or press Done.</p>}
      <div className="people">
        <PersonForm ref={form} draftKey={draftKey(eventId)} contacts={offered} taken={taken} onSubmit={() => void submit()} />
      </div>
      <FormError>{error}</FormError>
      <div className="modal-actions">
        <Button variant="secondary" onClick={onClose}>
          {added.length > 0 ? 'Done' : 'Cancel'}
        </Button>
        <Button busy={busy} onClick={() => void submit()}>
          Add to event
        </Button>
      </div>
    </Modal>
  )
}
