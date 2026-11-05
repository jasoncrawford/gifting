import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { Button, LinkButton } from '../components/Button'
import { CommentBubble } from '../components/CommentBubble'
import { Composer } from '../components/Composer'
import { DecisionPanel } from '../components/DecisionPanel'
import { DeleteIdeaDialog } from '../components/DeleteIdeaDialog'
import { FormError } from '../components/FormError'
import { IdeaTitle } from '../components/IdeaTitle'
import { NotFound } from '../components/NotFound'
import { PhotoOffer } from '../components/PhotoOffer'
import { SubscribeToggle } from '../components/SubscribeToggle'
import { api, ApiError } from '../lib/api'
import { eventQuery } from '../lib/events'
import { ideaKey, ideaQuery, isNotFound, refreshIdea, threadQuery, withChange, type CommentView, type IdeaPage } from '../lib/idea'
import { useSession } from '../lib/session'
import './Idea.css'

// One idea: its title, who it is for, the thread, and what the group has decided. What shows depends
// on who is looking: the recipient of an own idea sees only the idea and their notes.
export function Idea() {
  const { id = '' } = useParams()
  const query = useQuery(ideaQuery(id))
  // An idea gone from the server keeps its last page here, so a draft can still be shown.
  const page = query.data
  if (!page) {
    if (isNotFound(query.error)) return <NotFound />
    if (query.isError) {
      return (
        <div className="idea-problem">
          <p role="alert">We couldn't load this idea.</p>
          <Button onClick={() => void query.refetch()}>Try again</Button>
        </div>
      )
    }
    return <p role="status">Loading the idea</p>
  }
  return <IdeaBody key={id} page={page} missing={isNotFound(query.error)} />
}

function IdeaBody({ page, missing }: { page: IdeaPage; missing: boolean }) {
  const { person } = useSession()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const { context } = page
  const ideaId = page.idea.id
  const mine = page.access === 'own'
  const event = useQuery(eventQuery(context.eventId))
  const thread = useQuery(threadQuery(ideaId))
  const [hasDraft, setHasDraft] = useState(false)
  const [deleted, setDeleted] = useState(false)
  const [posted, setPosted] = useState(false)
  const [asking, setAsking] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const deleteButton = useRef<HTMLButtonElement>(null)
  const wasAsking = useRef(false)
  const notesId = useId()
  const commentsId = useId()

  // Gone: someone deleted it while a draft was open. The draft stays to be copied.
  const gone = deleted || (missing && hasDraft)
  const refresh = useCallback(() => void refreshIdea(queryClient, ideaId, context.eventId), [queryClient, ideaId, context.eventId])
  const onPosted = useCallback(() => {
    setPosted(true)
    refresh()
  }, [refresh])
  const onGone = useCallback(() => setDeleted(true), [])
  const onDraft = useCallback((has: boolean) => setHasDraft(has), [])

  // Once the dialog has closed without deleting, the keyboard goes back to the button that opened it.
  useEffect(() => {
    if (wasAsking.current && !asking) deleteButton.current?.focus()
    wasAsking.current = asking
  }, [asking])

  if (missing && !gone) return <NotFound />

  const detail = event.data
  const earlier = !!detail && context.occurrenceId !== detail.occurrenceId
  // Nothing can change once the occasion has passed. While that is unknown, nothing is offered.
  const readOnly = detail ? detail.isPast || earlier : !event.isError
  const eventPath = earlier ? `/events/${context.eventId}/o/${context.occurrenceId}` : `/events/${context.eventId}`
  const recipient = context.recipient.name
  const idea = page.idea
  const sunk = idea.withdrawn || (page.access === 'group' && page.idea.decision === 'no')
  const group = page.access === 'group' ? page.idea : null
  const candidates = (detail?.members ?? []).filter((m) => m.participates && m.person.id !== context.recipient.id).map((m) => m.person)
  const offerPhoto = posted && !!person && !person.photoUrl && !person.photoPromptedAt

  async function setWithdrawn(next: boolean) {
    setProblem(null)
    await queryClient.cancelQueries({ queryKey: ideaKey(ideaId) })
    queryClient.setQueryData<IdeaPage>(ideaKey(ideaId), (p) => withChange(p, { withdrawn: next }))
    try {
      await api(`/api/ideas/${ideaId}/${next ? 'withdraw' : 'restore'}`, { method: 'POST' })
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) setProblem("We couldn't save that. It's back as it was.")
    } finally {
      refresh()
    }
  }

  const subtitle = mine
    ? 'Your idea'
    : group?.isOwn
      ? `For ${recipient}, ${recipient}'s own idea`
      : `For ${recipient}, suggested by ${context.suggestedBy.id === person?.id ? 'you' : context.suggestedBy.name}`
  const explainer = mine
    ? null
    : group?.isOwn
      ? `${recipient} can see this idea and ${recipient}'s notes, but not the comments or the decision.`
      : `${recipient} can't see this idea or anything on this page.`
  const showNotes = mine || !!group?.isOwn
  const canDelete = mine || !!group?.canDelete
  const canRename = !readOnly && !gone && (mine || !!group?.canRename)

  const bubbles = (list: CommentView[], noun: 'comment' | 'note', empty: string): ReactNode =>
    list.length === 0 ? (
      thread.isError ? null : thread.data ? <p className="idea-empty">{empty}</p> : null
    ) : (
      <div className="idea-thread">
        {list.map((c) => (
          <CommentBubble key={c.id} comment={c} noun={noun} readOnly={readOnly || gone} onChanged={refresh} onGone={refresh} />
        ))}
      </div>
    )

  const threadProblem = thread.isError && (
    <div className="idea-problem">
      <p role="alert">We couldn't load the {mine ? 'notes' : 'thread'}.</p>
      <Button onClick={() => void thread.refetch()}>Try again</Button>
    </div>
  )

  return (
    <div className="idea">
      {gone ? (
        <div className="idea-gone" role="alert">
          <p>This idea was deleted</p>
          <p>What you wrote is still here to copy.</p>
          <LinkButton to={eventPath}>Back to {context.eventTitle}</LinkButton>
        </div>
      ) : (
        <Link className="idea-back" to={eventPath}>
          Back to {context.eventTitle}
        </Link>
      )}

      <div className="idea-head">
        <IdeaTitle ideaId={ideaId} eventId={context.eventId} title={idea.title} sunk={sunk} canRename={canRename} onGone={refresh} />
        <p className="idea-for">{subtitle}</p>
        {group?.withdrawn && <p className="idea-tag">{recipient} changed their mind</p>}
      </div>
      {explainer && <p className="idea-explainer">{explainer}</p>}

      {!readOnly && !gone && (mine || canDelete) && (
        <div className="idea-actions">
          {mine && (
            <Button variant="secondary" onClick={() => void setWithdrawn(!idea.withdrawn)}>
              {idea.withdrawn ? 'Put it back' : 'I changed my mind'}
            </Button>
          )}
          {canDelete && (
            <Button ref={deleteButton} variant="secondary" onClick={() => setAsking(true)}>
              Delete idea
            </Button>
          )}
        </div>
      )}
      <FormError>{problem}</FormError>

      <div className="idea-columns">
        <div className="idea-main">
          {showNotes && (
            <section className="idea-section" aria-labelledby={notesId}>
              <h2 id={notesId}>{mine ? 'Your notes' : `${recipient}'s notes`}</h2>
              {threadProblem}
              {bubbles(thread.data?.notes ?? [], 'note', mine ? 'Add notes for the group, like a size or a color.' : `${recipient} hasn't added any notes.`)}
              {mine && !readOnly && (
                <Composer ideaId={ideaId} kind="note" gone={gone} onPosted={onPosted} onGone={onGone} onDraft={onDraft} />
              )}
            </section>
          )}
          {!mine && (
            <section className="idea-section" aria-labelledby={commentsId}>
              <h2 id={commentsId}>Comments</h2>
              {threadProblem}
              {bubbles(thread.data?.comments ?? [], 'comment', 'No comments yet. Start the conversation.')}
              {!readOnly && (
                <Composer ideaId={ideaId} kind="comment" gone={gone} onPosted={onPosted} onGone={onGone} onDraft={onDraft} />
              )}
            </section>
          )}
          {offerPhoto && <PhotoOffer />}
        </div>

        {group && !gone && (
          <div className="idea-side">
            <DecisionPanel idea={group} eventId={context.eventId} candidates={candidates} readOnly={readOnly} />
            {!readOnly && <SubscribeToggle ideaId={ideaId} />}
          </div>
        )}
      </div>

      {asking && (
        <DeleteIdeaDialog
          variant={mine ? 'recipient' : 'group'}
          ideaId={ideaId}
          onDeleted={() => navigate(eventPath)}
          onClose={() => setAsking(false)}
        />
      )}
    </div>
  )
}
