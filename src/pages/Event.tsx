import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { Button } from '../components/Button'
import { EmailProblemNotice } from '../components/EmailProblemNotice'
import { EventDigestToggle } from '../components/EventDigestToggle'
import { InviteDialog } from '../components/InviteDialog'
import { NotFound } from '../components/NotFound'
import { PaperHeader } from '../components/PaperHeader'
import { PlainPage } from '../components/PlainPage'
import { PeoplePanel } from '../components/PeoplePanel'
import { PhotoOffer } from '../components/PhotoOffer'
import { RecipientCard } from '../components/RecipientCard'
import { WishList } from '../components/WishList'
import { ApiError } from '../lib/api'
import { daysLabel, daysUntil, formatDay, formatFull } from '../lib/days'
import { useDragging } from '../lib/dragging'
import { useFocusFromHash } from '../lib/hashFocus'
import { eventQuery, eventViewQuery, type EventDetail, type EventView } from '../lib/events'
import { useIdeaActions } from '../lib/ideaActions'
import { paperFor } from '../lib/paper'
import { useSession } from '../lib/session'
import './Event.css'

const notFound = (error: unknown) => error instanceof ApiError && error.status === 404

// What the page shows while someone is dragging: the lists as they were when the drag began, so
// nothing moves under their hand. It catches up when they let go.
function useHeldWhile<T>(held: boolean, value: T): T {
  const kept = useRef(value)
  if (!held) kept.current = value
  return kept.current
}

// The event page: a banner, then the viewer's wish list if they have one, then a card for everyone else.
// /events/:id shows the current occasion; /events/:eventId/o/:occurrenceId a specific one.
export function Event() {
  const params = useParams()
  const eventId = params.id ?? params.eventId ?? ''
  const detail = useQuery(eventQuery(eventId))

  if (notFound(detail.error)) return <PlainPage><NotFound /></PlainPage>
  if (detail.isError) {
    return (
      <PlainPage>
        <div className="event-problem">
          <p role="alert">We couldn't load this event.</p>
          <Button onClick={() => void detail.refetch()}>Try again</Button>
        </div>
      </PlainPage>
    )
  }
  if (!detail.data) return <PlainPage><p role="status">Loading the event</p></PlainPage>

  const known = [detail.data.occurrenceId, ...detail.data.pastOccurrences.map((o) => o.id)]
  const occurrenceId = params.occurrenceId ?? detail.data.occurrenceId
  if (!occurrenceId || !known.includes(occurrenceId)) return <PlainPage><NotFound /></PlainPage>
  return <EventBody event={detail.data} occurrenceId={occurrenceId} />
}

function EventBody({ event, occurrenceId }: { event: EventDetail; occurrenceId: string }) {
  const { person } = useSession()
  const view = useQuery(eventViewQuery(event.id, occurrenceId))
  const { isDragging, setDragging } = useDragging()
  const [problem, setProblem] = useState<string | null>(null)
  const [inviting, setInviting] = useState(false)
  const [added, setAdded] = useState(false)
  const inviteButton = useRef<HTMLButtonElement>(null)
  // Leaving the page mid-drag must not leave updates held back.
  useEffect(() => () => setDragging(false), [setDragging])

  // An earlier occurrence, or the current one once it has passed (when all have, the last stays current).
  const earlier = occurrenceId !== event.occurrenceId
  const readOnly = earlier || event.isPast
  const date = (earlier ? event.pastOccurrences.find((o) => o.id === occurrenceId)?.date : event.date) ?? undefined
  const shown = useHeldWhile<EventView | undefined>(isDragging, view.data)
  const justAdded = useCallback(() => setAdded(true), [])
  const actions = useIdeaActions(event.id, occurrenceId, setProblem, justAdded)

  const names = useMemo(() => {
    const byId = new Map<string, string>()
    for (const m of event.members) byId.set(m.person.id, m.person.name)
    for (const r of event.removedMembers) byId.set(r.person.id, r.person.name)
    return byId
  }, [event])
  const nameOf = (id: string) => (id === person?.id ? 'you' : (names.get(id) ?? 'someone'))
  // The digest's "Add an idea" link ends in #add-<person>: the keyboard goes to that card's box.
  useFocusFromHash(!!shown, (hash) => {
    const id = /^#add-([0-9a-f-]{36})$/.exec(hash)?.[1]
    return id ? document.getElementById(id === person?.id ? 'add-for-yourself' : `add-for-${id}`) : null
  })

  if (notFound(view.error)) return <PlainPage><NotFound /></PlainPage>
  // After the first idea, once: the server remembers a Skip.
  const offerPhoto = added && person && !person.photoUrl && !person.photoPromptedAt

  return (
    <>
      <Banner event={event} date={date} past={readOnly}>
        {!readOnly && (
          <Button ref={inviteButton} className="event-invite" onClick={() => setInviting(true)}>
            Invite someone
          </Button>
        )}
      </Banner>
      <main id="main" className="event page-body">
        {problem && (
          <p className="event-problem-line" role="alert">
            {problem}
          </p>
        )}
        {offerPhoto && <PhotoOffer />}

        {view.isError && (
          <div className="event-problem">
            <p role="alert">We couldn't load the ideas.</p>
            <Button onClick={() => void view.refetch()}>Try again</Button>
          </div>
        )}

        {shown && person && !readOnly && !shown.wishList && shown.recipients.length === 0 && (
          <p className="event-no-recipients">
            Nobody on this event gets gifts yet. Open People below and turn on "Gets gifts" for whoever it's for.
          </p>
        )}

        {shown && person && (
          <div className="event-lists">
            {shown.wishList && <WishList ideas={shown.wishList} person={person} actions={actions} readOnly={readOnly} />}
            {shown.recipients.length > 0 && (
              <section className="event-section" {...(shown.wishList ? { 'aria-labelledby': 'others-title' } : { 'aria-label': 'Ideas' })}>
                <div className="event-section-head">
                  {/* Only needed to set the others apart from the viewer's own list. */}
                  {shown.wishList && <h2 id="others-title">Everyone else</h2>}
                  <p>People only see the ideas they added for themselves, marked in yellow. Everything else here stays hidden from the person it's for.</p>
                </div>
                {shown.recipients.map((r) => (
                  <RecipientCard key={r.person.id} recipient={r} nameOf={nameOf} actions={actions} readOnly={readOnly} />
                ))}
              </section>
            )}
          </div>
        )}

        {!readOnly && person && <EmailProblemNotice event={event} />}
        {!readOnly && person && (
          <div className="event-lists">
            <EventDigestToggle eventId={event.id} on={event.viewerDigestOn} />
            <PeoplePanel event={event} viewerId={person.id} />
          </div>
        )}
      </main>
      {inviting && (
        <InviteDialog
          eventId={event.id}
          memberNames={event.members.map((m) => m.person.name)}
          onClose={() => {
            setInviting(false)
            // Once the dialog has gone.
            setTimeout(() => inviteButton.current?.focus())
          }}
        />
      )}
    </>
  )
}

function Banner({ event, date, past, children }: { event: EventDetail; date: string | undefined; past: boolean; children: ReactNode }) {
  const { state, pathname, search } = useLocation()
  const navigate = useNavigate()
  const heading = useRef<HTMLHeadingElement>(null)
  // Arriving from somewhere that left the keyboard nowhere (a deleted idea): start at the page's heading.
  const wanted = !!state?.focusHeading
  useEffect(() => {
    if (!wanted) return
    heading.current?.focus()
    navigate(pathname + search, { replace: true, state: null })
  }, [wanted, navigate, pathname, search])
  const when = date ? (past ? `${formatFull(date)}. This occasion has passed, so it can't be changed.` : formatDay(date)) : ''
  const togo = date && !past && daysUntil(date) >= 0 ? daysLabel(date) : ''
  return (
    <PaperHeader pattern={paperFor(event.kind)} ribbonAt={76} ribbonColor="var(--ribbon)">
      <div className="event-banner-row">
        <div className="event-banner-tag">
          <h1 ref={heading} tabIndex={-1}>{event.title}</h1>
          {when && <p>{when}</p>}
          {togo && <p className="event-banner-togo">{togo}</p>}
        </div>
        {children}
      </div>
    </PaperHeader>
  )
}
