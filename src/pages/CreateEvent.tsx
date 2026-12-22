import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState, type FormEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { OCCASIONS, occasionFor, upcomingDate } from '../../shared/calendar/occasions'
import { Button } from '../components/Button'
import { FormError } from '../components/FormError'
import { PaperBand } from '../components/PaperBand'
import { PeopleList, entryBody, type PeopleListHandle, type PersonEntry } from '../components/PeopleList'
import { PhotoOffer } from '../components/PhotoOffer'
import { TextField } from '../components/TextField'
import { api, ApiError } from '../lib/api'
import { formatDay, todayInNewYork } from '../lib/days'
import { contactsQuery } from '../lib/events'
import { useKeepDraft, useKeptDraft } from '../lib/drafts'
import { useSession } from '../lib/session'
import { useDraft } from '../lib/unsaved'
import './CreateEvent.css'

const OTHER_KINDS = [
  { kind: 'birthday', label: 'Birthday' },
  { kind: 'anniversary', label: 'Anniversary' },
  { kind: 'other_annual', label: 'Other annual event' },
  { kind: 'one_time', label: 'One-time event' },
]
const KINDS = [...OCCASIONS.map((o) => ({ kind: o.kind, label: o.title })), ...OTHER_KINDS]

// The half-made event, kept on the device until it is made. The person half-entered under "Add
// someone" is kept with its own key.
const DRAFT = 'new-event'
type Kept = {
  kind: string
  title: string
  titleTouched: boolean
  date: string
  yourGifts: boolean
  entries: PersonEntry[]
  token?: string
}

// Step 1 to 4 on one page: the occasion, its date, the people, then create.
export function CreateEvent() {
  const { person } = useSession()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [params] = useSearchParams()
  const contacts = useQuery(contactsQuery)
  const people = useRef<PeopleListHandle>(null)

  const initial = KINDS.some((k) => k.kind === params.get('kind')) ? params.get('kind')! : ''
  const kept = useKeptDraft<Kept>(DRAFT)
  // One per draft: sending it again after a lost answer gives back the first event, not a second.
  const token = useRef(kept?.token ?? crypto.randomUUID())
  const [kind, setKind] = useState(kept?.kind ?? initial)
  const [title, setTitle] = useState(kept?.title ?? occasionFor(initial)?.title ?? '')
  const [titleTouched, setTitleTouched] = useState(kept?.titleTouched ?? false)
  const [date, setDate] = useState(kept?.date ?? '')
  const [yourGifts, setYourGifts] = useState(kept?.yourGifts ?? false)
  const [entries, setEntries] = useState<PersonEntry[]>(kept?.entries ?? [])
  const [errors, setErrors] = useState<{ kind?: string; title?: string; date?: string }>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [createdId, setCreatedId] = useState<string | null>(null)
  const started = kind !== initial || titleTouched || date !== '' || yourGifts || entries.length > 0
  // Nothing is saved until the event is made. Once it is on its way, the save stands for it.
  useDraft(!busy && !createdId && started)
  // Kept on the device until the event is made, so one cut off on its way comes back.
  useKeepDraft(DRAFT, !createdId && started ? { kind, title, titleTouched, date, yourGifts, entries, token: token.current } : null)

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
    // Whoever is half-entered in "Add someone" is added now if valid, and otherwise blocks the event.
    const listed = people.current ? people.current.commit() : entries
    if (Object.keys(found).length > 0 || !listed) return

    setBusy(true)
    setFormError(null)
    try {
      const everyone = [{ personId: person.id, getsGifts: yourGifts, participates: true }, ...listed.map(entryBody)]
      const { id } = await api<{ id: string }>('/api/events', {
        method: 'POST',
        json: { kind, title: title.trim(), ...(dated ? { date } : {}), people: everyone, clientToken: token.current },
      })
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
      <PaperBand pattern="confetti" />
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
          ref={people}
          draftKey={`${DRAFT}:person`}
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
