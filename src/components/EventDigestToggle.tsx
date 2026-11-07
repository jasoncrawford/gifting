import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api'
import { useSession } from '../lib/session'
import { FormError } from './FormError'
import './SubscribeToggle.css'

// The viewer's daily digest for this event, the same switch Settings has for each event.
export function EventDigestToggle({ eventId, on }: { eventId: string; on: boolean }) {
  const queryClient = useQueryClient()
  const { person } = useSession()
  // What was just chosen, shown until the server has answered and the real value is back.
  const [chosen, setChosen] = useState<boolean | null>(null)
  const [failed, setFailed] = useState(false)
  if (!person) return null
  const allOff = person.emailPreferences.allEmailOff

  async function set(next: boolean) {
    setChosen(next)
    setFailed(false)
    try {
      await api(`/api/events/${eventId}/members/${person!.id}`, { method: 'PATCH', json: { digestOn: next } })
    } catch {
      setFailed(true)
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['event', eventId], exact: true }),
      queryClient.invalidateQueries({ queryKey: ['events'] }),
    ])
    setChosen(null)
  }

  return (
    <section className="subscribe">
      <label className="subscribe-row">
        <span>Email me a daily digest of what's new here</span>
        <input type="checkbox" checked={chosen ?? on} disabled={allOff} onChange={(e) => void set(e.target.checked)} />
      </label>
      {allOff && (
        <p className="subscribe-note">
          Your email is turned off in <Link to="/settings">settings</Link>, so nothing will be sent.
        </p>
      )}
      <FormError>{failed ? "We couldn't save that. It's back as it was." : null}</FormError>
    </section>
  )
}
