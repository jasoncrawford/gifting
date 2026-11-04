import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { OCCASIONS, occasionFor, upcomingDate } from '../../server/calendar/occasions'
import { Button } from '../components/Button'
import { FormError } from '../components/FormError'
import { PeopleList, type PersonEntry } from '../components/PeopleList'
import { PhotoOffer } from '../components/PhotoOffer'
import { TextField } from '../components/TextField'
import { api, ApiError } from '../lib/api'
import { formatDay, todayInNewYork } from '../lib/days'
import { contactsQuery } from '../lib/events'
import { useSession } from '../lib/session'
import './CreateEvent.css'

const OTHER_KINDS = [
  { kind: 'birthday', label: 'Birthday' },
  { kind: 'anniversary', label: 'Anniversary' },
  { kind: 'other_annual', label: 'Other annual event' },
  { kind: 'one_time', label: 'One-time event' },
]
const KINDS = [...OCCASIONS.map((o) => ({ kind: o.kind, label: o.title })), ...OTHER_KINDS]

type Member = { member: { person: { id: string } } }

// The body for one person on the list. A contact is added by id; anyone else by name and email.
function entryBody(e: PersonEntry) {
  if (e.personId) {
    // A contact with no email can't take part until one is added, which happens after the event exists.
    const waiting = !e.emailKnown && e.email !== ''
    return { personId: e.personId, getsGifts: e.getsGifts, participates: waiting ? false : e.participates }
  }
  return { name: e.name, ...(e.email ? { email: e.email } : {}), getsGifts: e.getsGifts, participates: e.participates }
}

// Step 1 to 4 on one page: the occasion, its date, the people, then create.
export function CreateEvent() {
  const { person } = useSession()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [params] = useSearchParams()
  const contacts = useQuery(contactsQuery)

  const initial = KINDS.some((k) => k.kind === params.get('kind')) ? params.get('kind')! : ''
  const [kind, setKind] = useState(initial)
  const [title, setTitle] = useState(occasionFor(initial)?.title ?? '')
  const [titleTouched, setTitleTouched] = useState(false)
  const [date, setDate] = useState('')
  const [yourGifts, setYourGifts] = useState(false)
  const [entries, setEntries] = useState<PersonEntry[]>([])
  const [errors, setErrors] = useState<{ kind?: string; title?: string; date?: string }>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [createdId, setCreatedId] = useState<string | null>(null)

  const holiday = occasionFor(kind)
  const dated = kind !== '' && !holiday
  const repeats = kind !== '' && kind !== 'one_time'

  function chooseKind(next: string) {
    setKind(next)
    setErrors({})
    if (!titleTouched) setTitle(occasionFor(next)?.title ?? '')
  }

  async function create(e: FormEvent) {
    e.preventDefault()
    if (!person) return
    const found: typeof errors = {}
    if (!kind) found.kind = 'Pick an occasion.'
    if (kind && !title.trim()) found.title = 'Give the event a name.'
    if (dated && !date) found.date = 'Pick a date.'
    setErrors(found)
    if (Object.keys(found).length > 0) return

    setBusy(true)
    setFormError(null)
    try {
      const people = [{ personId: person.id, getsGifts: yourGifts, participates: true }, ...entries.map(entryBody)]
      const { id } = await api<{ id: string }>('/api/events', {
        method: 'POST',
        json: { kind, title: title.trim(), ...(dated ? { date } : {}), people },
      })
      await addMissingEmails(id, entries)
      await queryClient.invalidateQueries({ queryKey: ['events'] })
      await queryClient.invalidateQueries({ queryKey: ['suggestions'] })
      await queryClient.invalidateQueries({ queryKey: ['contacts'] })
      if (!person.photoUrl && !person.eventPhotoPromptedAt) setCreatedId(id)
      else navigate(`/events/${id}`)
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : "That didn't work. Try again.")
    } finally {
      setBusy(false)
    }
  }

  if (createdId) {
    return (
      <div className="create">
        <h1>Your event is ready</h1>
        <PhotoOffer prompt="eventPhotoPromptedAt" onDone={() => navigate(`/events/${createdId}`)} />
      </div>
    )
  }

  return (
    <form className="create" onSubmit={create} noValidate>
      <h1>New event</h1>

      <div className="create-field">
        <label htmlFor="create-kind">Occasion</label>
        <select
          id="create-kind"
          value={kind}
          aria-invalid={errors.kind ? true : undefined}
          aria-describedby={errors.kind ? 'create-kind-error' : undefined}
          onChange={(e) => chooseKind(e.target.value)}
        >
          <option value="">Choose an occasion</option>
          {KINDS.map((k) => (
            <option key={k.kind} value={k.kind}>
              {k.label}
            </option>
          ))}
        </select>
        {errors.kind && (
          <p id="create-kind-error" className="field-error" role="alert">
            {errors.kind}
          </p>
        )}
      </div>

      {kind && (
        <TextField
          label="Event name"
          value={title}
          error={errors.title}
          placeholder={kind === 'birthday' ? "Nora's 5th birthday" : undefined}
          onChange={(e) => {
            setTitle(e.target.value)
            setTitleTouched(true)
          }}
        />
      )}

      {holiday && (
        <dl className="create-when">
          <dt>Date</dt>
          <dd>{formatDay(upcomingDate(holiday.recurrence, todayInNewYork()))}</dd>
        </dl>
      )}
      {dated && (
        <TextField label="Date" type="date" value={date} error={errors.date} min={todayInNewYork()} onChange={(e) => setDate(e.target.value)} />
      )}
      {repeats && <p className="create-repeat">Repeats every year</p>}

      <section className="create-people" aria-labelledby="create-people-title">
        <h2 id="create-people-title">People</h2>
        <p className="create-hint">Only people who take part get an invitation. People who only get gifts don't need an email.</p>
        <PeopleList
          you={person ? { name: person.name, getsGifts: yourGifts, onGetsGiftsChange: setYourGifts } : undefined}
          entries={entries}
          onChange={setEntries}
          contacts={contacts.data?.contacts ?? []}
        />
      </section>

      <div className="create-submit">
        <Button type="submit" busy={busy}>
          Create event
        </Button>
        <FormError>{formError}</FormError>
      </div>
    </form>
  )
}

// A contact who had no email, and was given one here, takes part once the event exists. The event is
// already made, so a failure here leaves them as someone who only gets gifts, who can be fixed on the event.
async function addMissingEmails(eventId: string, entries: PersonEntry[]): Promise<void> {
  for (const e of entries) {
    if (!e.personId || e.emailKnown || e.email === '' || !e.participates) continue
    try {
      const { member } = await api<Member>(`/api/events/${eventId}/members/${e.personId}`, { method: 'PATCH', json: { email: e.email } })
      await api(`/api/events/${eventId}/members/${member.person.id}`, { method: 'PATCH', json: { participates: true } })
    } catch {
      // Left as gifts-only.
    }
  }
}
