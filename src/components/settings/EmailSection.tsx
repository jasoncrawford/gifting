import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../../lib/api'
import { eventsQuery } from '../../lib/events'
import type { Account } from '../../lib/session'
import { FormError } from '../FormError'

// The global switch, then the daily digest for each event. With all email off the rest stay in view
// but can't be changed, so it's clear what the switch is holding back.
export function EmailSection({ person }: { person: Account }) {
  const queryClient = useQueryClient()
  const events = useQuery(eventsQuery('upcoming'))
  const allOff = person.emailPreferences.allEmailOff
  // What was just chosen, shown until the server has answered and the real value is back.
  const [chosenOff, setChosenOff] = useState<boolean | null>(null)
  const [chosenDigest, setChosenDigest] = useState<Record<string, boolean>>({})
  const [error, setError] = useState<string | null>(null)

  async function setAllOff(off: boolean) {
    setChosenOff(off)
    setError(null)
    try {
      await api('/api/account', { method: 'PATCH', json: { allEmailOff: off } })
    } catch {
      setError("We couldn't save that. It's back as it was.")
    }
    await queryClient.invalidateQueries({ queryKey: ['account'] })
    setChosenOff(null)
  }

  async function setDigest(eventId: string, on: boolean) {
    setChosenDigest((c) => ({ ...c, [eventId]: on }))
    setError(null)
    try {
      await api(`/api/events/${eventId}/members/${person.id}`, { method: 'PATCH', json: { digestOn: on } })
    } catch {
      setError("We couldn't save that. It's back as it was.")
    }
    await queryClient.invalidateQueries({ queryKey: ['events'] })
    setChosenDigest(({ [eventId]: _, ...rest }) => rest)
  }

  const off = chosenOff ?? allOff
  return (
    <section className="settings-section" aria-labelledby="settings-email">
      <h2 id="settings-email">Email</h2>
      {person.emailStatus === 'bounced' && (
        <p className="settings-note" role="status">
          Emails to {person.email} are bouncing, so we've stopped sending you notifications. To start them again, change your email below. You can
          enter the same address if it's working now.
        </p>
      )}
      {person.emailStatus === 'complained' && (
        <p className="settings-note" role="status">
          You marked an email from us as spam, so we've stopped sending you notifications. To start them again, change your email below. You can
          enter the same address.
        </p>
      )}
      <label className="settings-row">
        <span>Turn off all email from Under Wraps</span>
        <input type="checkbox" checked={off} onChange={(e) => void setAllOff(e.target.checked)} />
      </label>
      <p className="settings-note">Invitations and sign-in links you ask for still arrive.</p>
      {off && <p className="settings-note">All email is off, so the choices below are paused until you turn it back on.</p>}
      <h3>Daily digest</h3>
      {events.isPending && <p role="status">Loading your events…</p>}
      {events.isError && <p role="alert">We couldn't load your events.</p>}
      {events.data && events.data.events.length === 0 && <p className="settings-note">You're not in any upcoming events.</p>}
      {events.data && events.data.events.length > 0 && (
        <ul className="settings-list">
          {events.data.events.map((e) => (
            <li key={e.id}>
              <label className="settings-row">
                <span>{e.title}</span>
                <input
                  type="checkbox"
                  aria-label={`Daily digest for ${e.title}`}
                  checked={chosenDigest[e.id] ?? e.digestOn}
                  disabled={off}
                  onChange={(ev) => void setDigest(e.id, ev.target.checked)}
                />
              </label>
            </li>
          ))}
        </ul>
      )}
      <p className="settings-note">Emails about a single idea are switched on each idea's page.</p>
      <FormError>{error}</FormError>
    </section>
  )
}
