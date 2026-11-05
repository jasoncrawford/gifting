import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { formatFull } from '../lib/days'
import { PaperBand } from '../components/PaperBand'
import { eventsQuery } from '../lib/events'
import './PastEvents.css'

// Occasions that have happened, most recent first, as the server orders them.
export function PastEvents() {
  const past = useQuery(eventsQuery('past'))
  const rows = past.data?.events ?? null
  return (
    <div className="past">
      <PaperBand pattern="clouds" />
      <h1>Past events</h1>
      {past.isError && <p role="alert">We couldn't load your past events. Reload the page to try again.</p>}
      {rows && rows.length === 0 && <p>Nothing here yet. An event shows up here once its date has passed.</p>}
      {rows && rows.length > 0 && (
        <ul className="past-list" aria-label="Past occurrences">
          {rows.map((r) => (
            <li key={r.occurrenceId}>
              <Link to={`/events/${r.id}/o/${r.occurrenceId}`}>
                <span className="past-title">{r.title}</span>
                <span className="past-date">{formatFull(r.date)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <Link className="past-back" to="/">
        Back to coming up
      </Link>
    </div>
  )
}
