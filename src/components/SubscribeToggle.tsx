import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api'
import { subscriptionQuery } from '../lib/idea'
import { useSession } from '../lib/session'
import { FormError } from './FormError'
import './SubscribeToggle.css'

// "Email me new comments" for one idea. With all email off it is shown but can't be changed.
export function SubscribeToggle({ ideaId }: { ideaId: string }) {
  const queryClient = useQueryClient()
  const { person } = useSession()
  const query = useQuery(subscriptionQuery(ideaId))
  const key = subscriptionQuery(ideaId).queryKey
  // What was just chosen, shown until the server has answered and the real value is back.
  const [chosen, setChosen] = useState<boolean | null>(null)
  const set = useMutation({
    mutationFn: (on: boolean) => api<{ on: boolean }>(`/api/ideas/${ideaId}/subscription`, { method: 'PUT', json: { on } }),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: key })
      setChosen(null)
    },
  })
  const allOff = person?.emailPreferences.allEmailOff ?? false

  return (
    <section className="subscribe">
      <label className="subscribe-row">
        <span>Email me new comments</span>
        <input
          type="checkbox"
          checked={chosen ?? query.data?.on ?? false}
          disabled={allOff || !query.data}
          onChange={(e) => {
            setChosen(e.target.checked)
            set.mutate(e.target.checked)
          }}
        />
      </label>
      {allOff && (
        <p className="subscribe-note">
          Your email is turned off in <Link to="/settings">settings</Link>, so nothing will be sent.
        </p>
      )}
      <FormError>{set.isError ? "We couldn't save that. It's back as it was." : null}</FormError>
    </section>
  )
}
