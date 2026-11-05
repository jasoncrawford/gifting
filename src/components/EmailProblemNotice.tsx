import { useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { api } from '../lib/api'
import { messageFor } from '../lib/errors'
import type { EventDetail } from '../lib/events'
import { Button } from './Button'
import { TextField } from './TextField'
import './EmailProblemNotice.css'

const list = (names: string[]) =>
  names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

// One note for the whole event when mail to someone on it is bouncing. It says nothing about gifts,
// so everyone on the event sees it, recipients included. A person who has never signed in can have
// their address corrected here; a signed-in person fixes their own in settings.
export function EmailProblemNotice({ event }: { event: EventDetail }) {
  const queryClient = useQueryClient()
  const [correcting, setCorrecting] = useState<{ id: string; name: string } | null>(null)
  const [email, setEmail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const bouncing = event.members.filter((m) => m.emailProblem)
  if (bouncing.length === 0) return null

  async function save(e: FormEvent) {
    e.preventDefault()
    if (!correcting) return
    if (!email.trim()) return setError('Enter the correct email address.')
    setBusy(true)
    setError(null)
    try {
      await api(`/api/events/${event.id}/members/${correcting.id}`, { method: 'PATCH', json: { email } })
      await queryClient.invalidateQueries({ queryKey: ['event', event.id] })
      setCorrecting(null)
      setEmail('')
    } catch (err) {
      setError(messageFor(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="email-problem" aria-label="Email problems">
      <p className="email-problem-text" role="status">
        Emails to {list(bouncing.map((m) => m.person.name))} are bouncing.
      </p>
      {bouncing
        .filter((m) => m.canCorrectEmail && correcting?.id !== m.person.id)
        .map((m) => (
          <Button
            key={m.person.id}
            variant="secondary"
            aria-label={`Correct the address for ${m.person.name}`}
            onClick={() => {
              setCorrecting({ id: m.person.id, name: m.person.name })
              setEmail('')
              setError(null)
            }}
          >
            Correct the address
          </Button>
        ))}
      {correcting && (
        <form className="email-problem-form" onSubmit={save} noValidate>
          <TextField
            label={`Correct email address for ${correcting.name}`}
            type="email"
            autoComplete="off"
            autoFocus
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            error={error}
          />
          <div className="email-problem-actions">
            <Button type="submit" busy={busy}>
              Save address
            </Button>
            <Button variant="quiet" onClick={() => setCorrecting(null)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </section>
  )
}
