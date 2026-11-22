import { useQuery } from '@tanstack/react-query'
import { LinkButton } from '../components/Button'
import { PhotoOffer } from '../components/PhotoOffer'
import { Present } from '../components/Present'
import { Link } from 'react-router-dom'
import { formatShort } from '../lib/days'
import { eventsQuery, suggestionsQuery } from '../lib/events'
import { useGround } from '../lib/ground'
import { photoOfferPending } from '../lib/photoOffer'
import { useSession } from '../lib/session'
import './Home.css'

// Upcoming events as presents, occasions worth planning for, and a way into past events.
// A new signup is offered a photo here, once.
export function Home() {
  useGround('pine')
  const { person } = useSession()
  const events = useQuery(eventsQuery('upcoming'))
  const suggestions = useQuery(suggestionsQuery)
  const offerPhoto = person && !person.photoUrl && !person.photoPromptedAt && photoOfferPending(person.email)
  const upcoming = events.data?.events

  return (
    <div className="home">
      <div className="home-top">
        <h1 className="home-title">Coming up</h1>
        <LinkButton to="/events/new" className="button-add">
          Add an event
        </LinkButton>
      </div>

      {events.isError && <p role="alert">We couldn't load your events. Reload the page to try again.</p>}

      {upcoming && upcoming.length === 0 && (
        <section className="home-first" aria-labelledby="home-first-title">
          <h2 id="home-first-title">Start your first event</h2>
          <p>Pick an occasion, add the people, and everyone starts sharing ideas.</p>
          <LinkButton to="/events/new" className="button-add">
            Create your first event
          </LinkButton>
        </section>
      )}

      {upcoming && upcoming.length > 0 && (
        <section className="home-presents" aria-labelledby="home-upcoming-title">
          <h2 id="home-upcoming-title" className="visually-hidden">
            Upcoming events
          </h2>
          {upcoming.map((event, i) => (
            <Present key={event.id} event={event} index={i} />
          ))}
        </section>
      )}

      <section className="home-planning" aria-labelledby="home-planning-title">
        <h2 id="home-planning-title">Worth planning for</h2>
        <ul className="home-chips">
          {suggestions.data?.suggestions.map((s) => (
            <li key={s.kind}>
              <Link className="home-chip" to={`/events/new?kind=${s.kind}`}>
                Add {s.title}, {formatShort(s.date)}
              </Link>
            </li>
          ))}
          <li>
            <Link className="home-chip" to="/events/new?kind=birthday">
              Add a birthday
            </Link>
          </li>
        </ul>
      </section>

      <Link className="home-past" to="/past">
        See past events
      </Link>
      {offerPhoto && <PhotoOffer />}
    </div>
  )
}
