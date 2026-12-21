import { useId, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react'
import type { Contact } from '../lib/events'
import { matchByName } from '../lib/nameMatch'
import { parsePastedContact } from '../lib/pastedContact'
import { useKeepDraft, useKeptDraft } from '../lib/drafts'
import { useDraft } from '../lib/unsaved'
import { Button } from './Button'
import './PeopleList.css'

export type PersonEntry = {
  key: string
  name: string
  // Typed by the user. A contact's address is never shown to the browser.
  email: string
  personId?: string
  emailKnown: boolean
  getsGifts: boolean
  participates: boolean
}

// The body for one person on the list. A contact is added by id; anyone else by name and email.
export function entryBody(e: PersonEntry) {
  // A contact who has no email is given the one typed, as part of the same request.
  if (e.personId) return { personId: e.personId, ...(e.email ? { email: e.email } : {}), getsGifts: e.getsGifts, participates: e.participates }
  return { name: e.name, ...(e.email ? { email: e.email } : {}), getsGifts: e.getsGifts, participates: e.participates }
}

export type PeopleListHandle = {
  // Adds whoever is half-entered in "Add someone", if there is anyone. Returns the whole list, or null
  // when what was entered isn't valid, after showing what's wrong beside the field.
  commit: () => PersonEntry[] | null
}

export type PersonFormHandle = {
  // The person as entered, or null when they can't be added yet, after showing what's wrong beside
  // the field. The form keeps what was typed either way.
  read: () => PersonEntry | null
  // Whether anything has been typed or picked.
  started: () => boolean
  // Empties the form and puts the keyboard back in Name.
  clear: () => void
}

type ListProps = {
  ref?: Ref<PeopleListHandle>
  // Where the half-entered person is kept on the device.
  draftKey: string
  // The signed-in person, listed first with their own toggles.
  you?: { name: string; getsGifts: boolean; onGetsGiftsChange: (value: boolean) => void }
  entries: PersonEntry[]
  onChange: (entries: PersonEntry[]) => void
  contacts: Contact[]
}

// A person half-entered in the form, as kept on the device.
type KeptPerson = { name: string; email: string; picked: Contact | null; getsGifts: boolean; participates: boolean }

type FormProps = {
  ref?: Ref<PersonFormHandle>
  // Where what is typed is kept on the device until the person is added.
  draftKey: string
  // People who can be picked by name. The caller leaves out anyone already on the list or the event.
  contacts: Contact[]
  // Names already on the list or the event, for the repeated-name question.
  taken: string[]
  // Enter in a field, when it isn't picking a suggestion.
  onSubmit: () => void
  // Shown after the toggles, such as the button that adds the person.
  children?: ReactNode
}

const SHARED_ADDRESS = 'Use an address only this person reads. Anyone sharing it could see their gift discussions.'
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
const gate = (name: string) => `${name} only gets gifts, so they won't receive anything.`
const EMAIL_FORMAT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const EMAIL_NEEDED = 'Add an email address so they can take part, or turn off participates.'

function Toggle({ label, name, checked, disabled, onChange }: {
  label: string
  // The full accessible name, when the visible label is shared by several rows.
  name?: string
  checked: boolean
  disabled?: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <label className="toggle">
      <input type="checkbox" aria-label={name} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  )
}

// The list of people a new event starts with: name, email, and whether each gets gifts and takes
// part. Nothing here is saved until the event is.
export function PeopleList({ ref, draftKey, you, entries, onChange, contacts }: ListProps) {
  const form = useRef<PersonFormHandle>(null)
  const taken = [...(you ? [you.name] : []), ...entries.map((e) => e.name)]

  function add(): PersonEntry[] | null {
    const entry = form.current?.read()
    if (!entry) return null
    const added = [...entries, entry]
    onChange(added)
    form.current?.clear()
    return added
  }

  useImperativeHandle(ref, () => ({
    commit: () => (form.current?.started() ? add() : entries),
  }))

  const update = (key: string, patch: Partial<PersonEntry>) =>
    onChange(entries.map((e) => (e.key === key ? { ...e, ...patch } : e)))

  return (
    <div className="people">
      <ul className="people-list" aria-label="People on this event">
        {you && (
          <li className="people-row">
            <span className="people-name">{you.name} (you)</span>
            <div className="people-toggles">
              <Toggle label="Gets gifts" name={`${you.name} gets gifts`} checked={you.getsGifts} onChange={you.onGetsGiftsChange} />
              <Toggle label="Participates" name={`${you.name} participates`} checked disabled onChange={() => {}} />
            </div>
          </li>
        )}
        {entries.map((entry) => (
          <li key={entry.key} className="people-row">
            <span className="people-name">{entry.name}</span>
            {entry.email && <span className="people-email">{entry.email}</span>}
            <div className="people-toggles">
              <Toggle
                label="Gets gifts"
                name={`${entry.name} gets gifts`}
                checked={entry.getsGifts}
                disabled={entry.getsGifts && !entry.participates}
                onChange={(v) => update(entry.key, { getsGifts: v })}
              />
              <Toggle
                label="Participates"
                name={`${entry.name} participates`}
                checked={entry.participates}
                disabled={(entry.participates && !entry.getsGifts) || (!entry.participates && !entry.emailKnown)}
                onChange={(v) => update(entry.key, { participates: v })}
              />
              <Button variant="quiet" aria-label={`Remove ${entry.name}`} onClick={() => onChange(entries.filter((e) => e.key !== entry.key))}>
                Remove
              </Button>
            </div>
            {entry.getsGifts && !entry.participates && <p className="people-note">{gate(entry.name)}</p>}
          </li>
        ))}
      </ul>

      <fieldset className="people-add">
        <legend>Add someone</legend>
        <PersonForm
          ref={form}
          draftKey={draftKey}
          contacts={contacts.filter((c) => !entries.some((e) => e.personId === c.personId))}
          taken={taken}
          onSubmit={add}
        >
          <Button variant="secondary" onClick={() => add()}>
            Add person
          </Button>
        </PersonForm>
      </fieldset>
    </div>
  )
}

// The fields for one person: a name (or someone they know), an email when it's needed, and whether
// they get gifts and take part.
export function PersonForm({ ref, draftKey, contacts, taken, onSubmit, children }: FormProps) {
  const ids = useId()
  const kept = useKeptDraft<KeptPerson>(draftKey)
  const [name, setName] = useState(kept?.name ?? '')
  const [email, setEmail] = useState(kept?.email ?? '')
  const [picked, setPicked] = useState<Contact | null>(kept?.picked ?? null)
  const [getsGifts, setGetsGifts] = useState(kept?.getsGifts ?? false)
  const [participates, setParticipates] = useState(kept?.participates ?? true)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const [errors, setErrors] = useState<{ name?: string; email?: string; toggles?: string }>({})
  const started = !!(name.trim() || email.trim() || picked)
  useDraft(started)
  useKeepDraft(draftKey, started ? { name, email, picked, getsGifts, participates } : null)

  const query = name.trim().toLowerCase()
  const options = picked || !query ? [] : matchByName(contacts, query)
  const showOptions = open && options.length > 0
  const repeated = !picked && name.trim() !== '' && taken.some((n) => same(n, name))
  const needsEmail = picked ? !picked.emailKnown : true

  function pick(contact: Contact) {
    setPicked(contact)
    setName(contact.name)
    setParticipates(contact.emailKnown)
    setOpen(false)
    setErrors({})
  }

  function read(): PersonEntry | null {
    const next: typeof errors = {}
    if (!name.trim()) next.name = 'Enter a name.'
    if (!getsGifts && !participates) next.toggles = 'Turn on gets gifts or participates.'
    if (needsEmail && email.trim() && !EMAIL_FORMAT.test(email.trim())) next.email = 'Enter a valid email address.'
    else if (participates && needsEmail && !email.trim()) next.email = EMAIL_NEEDED
    setErrors(next)
    if (Object.keys(next).length > 0) {
      document.getElementById(`${ids}-${next.name ? 'name' : 'email'}`)?.focus()
      return null
    }
    return {
      key: crypto.randomUUID(),
      name: name.trim(),
      email: needsEmail ? email.trim() : '',
      personId: picked?.personId,
      emailKnown: picked ? picked.emailKnown : email.trim() !== '',
      getsGifts,
      participates,
    }
  }

  useImperativeHandle(ref, () => ({
    read,
    started: () => started,
    clear: () => {
      setName('')
      setEmail('')
      setPicked(null)
      setGetsGifts(false)
      setParticipates(true)
      setErrors({})
      document.getElementById(`${ids}-name`)?.focus()
      // Focusing opens the suggestions, and there's nothing typed to suggest from yet.
      setOpen(false)
    },
  }))

  // `Jane Smith <jane@example.com>`, as mail apps copy it, fills both fields from either one.
  function onPaste(e: React.ClipboardEvent, field: 'name' | 'email') {
    const contact = parsePastedContact(e.clipboardData.getData('text'))
    if (!contact) return
    e.preventDefault()
    // A bare address pasted into Email is just an address: nothing else changes.
    if (field === 'email' && !contact.name) {
      setEmail(contact.email)
      setErrors(({ email: _, ...rest }) => rest)
      return
    }
    // Typing a name over a picked contact unpicks them, so the address goes with the new name.
    if (field === 'name' || !name.trim()) {
      if (contact.name) setName(contact.name)
      setPicked(null)
      setOpen(false)
    }
    setEmail(contact.email)
    setErrors(({ toggles }) => (toggles ? { toggles } : {}))
  }

  function onNameKey(e: React.KeyboardEvent) {
    if (showOptions && e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((active + 1) % options.length)
    } else if (showOptions && e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((active + options.length - 1) % options.length)
    } else if (e.key === 'Escape') {
      setOpen(false)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (showOptions) pick(options[active] ?? options[0])
      else onSubmit()
    }
  }

  const emailDescribedBy = [errors.email && `${ids}-email-error`, `${ids}-shared`].filter(Boolean).join(' ')
  const nameDescribedBy = [errors.name && `${ids}-name-error`, repeated && `${ids}-repeat`].filter(Boolean).join(' ')

  return (
    <>
      <div className="people-field">
        <label htmlFor={`${ids}-name`}>Name</label>
        <input
          id={`${ids}-name`}
          role="combobox"
          aria-expanded={showOptions}
          aria-controls={`${ids}-options`}
          aria-autocomplete="list"
          aria-activedescendant={showOptions ? `${ids}-option-${active}` : undefined}
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={nameDescribedBy || undefined}
          autoComplete="off"
          value={name}
          onChange={(e) => {
            setName(e.target.value)
            setPicked(null)
            setOpen(true)
            setActive(0)
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onNameKey}
          onPaste={(e) => onPaste(e, 'name')}
        />
        {showOptions && (
          <ul id={`${ids}-options`} role="listbox" aria-label="People you know" className="people-options">
            {options.map((c, i) => (
              <li
                key={c.personId}
                id={`${ids}-option-${i}`}
                role="option"
                aria-selected={i === active}
                className={i === active ? 'people-option people-option-active' : 'people-option'}
                // Before the input loses focus, so the click isn't swallowed.
                onMouseDown={(e) => {
                  e.preventDefault()
                  pick(c)
                }}
              >
                {c.name}
              </li>
            ))}
          </ul>
        )}
        {errors.name && (
          <p id={`${ids}-name-error`} className="field-error" role="alert">
            {errors.name}
          </p>
        )}
        {repeated && (
          <p id={`${ids}-repeat`} className="people-note">
            There's already a {name.trim()} here. Is this the same person?
          </p>
        )}
      </div>

      {needsEmail && (
        <div className="people-field">
          <label htmlFor={`${ids}-email`}>Email</label>
          <input
            id={`${ids}-email`}
            type="email"
            autoComplete="off"
            value={email}
            aria-invalid={errors.email ? true : undefined}
            aria-describedby={emailDescribedBy}
            onChange={(e) => setEmail(e.target.value)}
            onPaste={(e) => onPaste(e, 'email')}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                onSubmit()
              }
            }}
          />
          {errors.email && (
            <p id={`${ids}-email-error`} className="field-error" role="alert">
              {errors.email}
            </p>
          )}
          <p id={`${ids}-shared`} className="people-note">
            {SHARED_ADDRESS}
          </p>
          {!picked && <p className="people-hint">Optional if they only get gifts.</p>}
        </div>
      )}

      <div className="people-toggles">
        <Toggle label="Gets gifts" checked={getsGifts} onChange={setGetsGifts} />
        <Toggle label="Participates" checked={participates} onChange={setParticipates} />
      </div>
      {getsGifts && !participates && name.trim() && <p className="people-note">{gate(name.trim())}</p>}
      {errors.toggles && (
        <p className="field-error" role="alert">
          {errors.toggles}
        </p>
      )}
      {children}
    </>
  )
}
