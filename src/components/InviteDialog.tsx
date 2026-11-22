import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useRef, useState } from 'react'
import { api, ApiError } from '../lib/api'
import { contactsQuery } from '../lib/events'
import { Button } from './Button'
import { FormError } from './FormError'
import { Modal } from './Modal'
import { PeopleList, entryBody, type PeopleListHandle, type PersonEntry } from './PeopleList'

type Props = {
  eventId: string
  // Everyone already on the event, for the repeated-name question.
  memberNames: string[]
  onClose: () => void
}

// Adds people to an existing event.
export function InviteDialog({ eventId, memberNames, onClose }: Props) {
  const queryClient = useQueryClient()
  const title = useId()
  const contacts = useQuery(contactsQuery)
  const people = useRef<PeopleListHandle>(null)
  const [entries, setEntries] = useState<PersonEntry[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit() {
    // Whoever is half-entered is added now if valid, and otherwise blocks sending.
    const listed = people.current ? people.current.commit() : entries
    if (!listed) return
    if (listed.length === 0) {
      setError('Add at least one person.')
      return
    }
    setBusy(true)
    setError(null)
    let left = listed
    try {
      for (const entry of listed) {
        await api(`/api/events/${eventId}/members`, { method: 'POST', json: entryBody(entry) })
        left = left.filter((e) => e.key !== entry.key)
      }
    } catch (err) {
      // Those already added are done; the rest, and whoever failed, stay on the list.
      setEntries(left)
      setError(err instanceof ApiError && err.status < 500 ? err.message : "That didn't work. Try again.")
      setBusy(false)
      void queryClient.invalidateQueries({ queryKey: ['event', eventId] })
      return
    }
    await queryClient.invalidateQueries({ queryKey: ['event', eventId] })
    await queryClient.invalidateQueries({ queryKey: ['contacts'] })
    onClose()
  }

  return (
    <Modal labelledBy={title} onClose={onClose}>
      <h2 id={title}>Invite someone</h2>
      <PeopleList ref={people} entries={entries} onChange={setEntries} contacts={contacts.data?.contacts ?? []} memberNames={memberNames} />
      <FormError>{error}</FormError>
      <div className="modal-actions">
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button busy={busy} onClick={submit}>
          Add to event
        </Button>
      </div>
    </Modal>
  )
}
