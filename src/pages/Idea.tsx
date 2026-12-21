import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { Button, LinkButton } from '../components/Button'
import { CommentBubble } from '../components/CommentBubble'
import { Composer } from '../components/Composer'
import { DecisionPanel } from '../components/DecisionPanel'
import { FormError } from '../components/FormError'
import { IdeaMenu, type MenuItem } from '../components/IdeaMenu'
import { IdeaTitle } from '../components/IdeaTitle'
import { NotFound } from '../components/NotFound'
import { PaperHeader } from '../components/PaperHeader'
import { PlainPage } from '../components/PlainPage'
import { SubscribeToggle } from '../components/SubscribeToggle'
import { useKeptRename } from '../components/TitleEditor'
import { api, ApiError } from '../lib/api'
import { eventQuery } from '../lib/events'
import { useFocusFromHash } from '../lib/hashFocus'
import { ideaKey, ideaQuery, isNotFound, refreshIdea, threadQuery, withChange, type CommentView, type IdeaPage } from '../lib/idea'
import { EventNames, useNames } from '../lib/names'
import { paperForId, ribbonFor } from '../lib/paper'
import { useSession } from '../lib/session'
import { DROP_DRAFTS } from '../lib/unsaved'
import './Idea.css'

// One idea: its title, who it is for, the thread, and what the group has decided. What shows depends
// on who is looking: the recipient of an own idea sees only the idea and their notes.
export function Idea() {
  const { id = '' } = useParams()
  const query = useQuery(ideaQuery(id))
  // An idea gone from the server keeps its last page here, so a draft can still be shown.
  const page = query.data
  if (!page) {
    if (isNotFound(query.error)) return <PlainPage><NotFound /></PlainPage>
    if (query.isError) {
      return (
        <PlainPage>
          <div className="idea-problem">
            <p role="alert">We couldn't load this idea.</p>
            <Button onClick={() => void query.refetch()}>Try again</Button>
          </div>
        </PlainPage>
      )
    }
    return <PlainPage><p role="status">Loading the idea</p></PlainPage>
  }
  return (
    <EventNames eventId={page.context.eventId}>
      <IdeaBody key={id} page={page} missing={isNotFound(query.error)} />
    </EventNames>
  )
}

function IdeaBody({ page, missing }: { page: IdeaPage; missing: boolean }) {
  const { person } = useSession()
  const label = useNames()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const { context } = page
  const ideaId = page.idea.id
  const mine = page.access === 'own'
  const event = useQuery(eventQuery(context.eventId))
  const thread = useQuery(threadQuery(ideaId))
  const [hasDraft, setHasDraft] = useState(false)
  const [deleted, setDeleted] = useState(false)
  // Renaming, and from where: the keyboard goes back there once it ends.
  // A rename kept from before the page was lost starts open.
  const [renaming, setRenaming] = useState<'menu' | 'pencil' | null>(useKeptRename(ideaId) ? 'pencil' : null)
  const menuButton = useRef<HTMLButtonElement>(null)
  const pencil = useRef<HTMLButtonElement>(null)
  const wasRenaming = useRef<'menu' | 'pencil' | null>(null)
  useEffect(() => {
    if (wasRenaming.current && !renaming) (wasRenaming.current === 'pencil' ? pencil : menuButton).current?.focus()
    wasRenaming.current = renaming
  }, [renaming])
  const [problem, setProblem] = useState<string | null>(null)
  const noteField = useRef<HTMLTextAreaElement>(null)
  const commentField = useRef<HTMLTextAreaElement>(null)
  const notesId = useId()
  const commentsId = useId()

  // Gone: someone deleted it while a draft was open. The draft stays to be copied.
  // The event's own answer counts too: it can be the first to say the person can no longer see any of this.
  const absent = missing || isNotFound(event.error)
  const gone = deleted || (absent && hasDraft)
  const refresh = useCallback(() => void refreshIdea(queryClient, ideaId, context.eventId), [queryClient, ideaId, context.eventId])
  const onGone = useCallback(() => setDeleted(true), [])
  const onDraft = useCallback((has: boolean) => setHasDraft(has), [])

  // A deleted comment leaves the keyboard nowhere, so it goes to the box for writing the next one.
  const onRemoved = (noun: 'comment' | 'note') => {
    ;(noun === 'note' ? noteField : commentField).current?.focus()
    refresh()
  }

  const detail = event.data
  const earlier = !!detail && context.occurrenceId !== detail.occurrenceId
  // Nothing can change once the occasion has passed. While that is unknown, or couldn't be found out, nothing is offered.
  const readOnly = detail ? detail.isPast || earlier : true
  // The digest's Reply link ends in #reply: the keyboard goes to the box for a comment (a note, for a recipient).
  useFocusFromHash(!readOnly && !gone && !absent, (hash) => (hash === '#reply' ? (mine ? noteField : commentField).current : null))

  if (absent && !gone) return <PlainPage><NotFound /></PlainPage>

  const eventPath = earlier ? `/events/${context.eventId}/o/${context.occurrenceId}` : `/events/${context.eventId}`
  const recipient = label(context.recipient)
  const idea = page.idea
  const sunk = idea.withdrawn || (page.access === 'group' && page.idea.decision === 'no')
  const group = page.access === 'group' ? page.idea : null
  const candidates = (detail?.members ?? []).filter((m) => m.participates && m.person.id !== context.recipient.id).map((m) => m.person)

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
      ? `${recipient}'s own idea`
      : `For ${recipient}, suggested by ${context.suggestedBy.id === person?.id ? 'you' : label(context.suggestedBy)}`
  const explainer = mine
    ? null
    : group?.isOwn
      ? `${recipient} can't see the comments or the decision.`
      : `${recipient} can't see this idea.`
  const showNotes = mine || !!group?.isOwn
  const canDelete = mine || !!group?.canDelete
  const canRename = !readOnly && !gone && (mine || !!group?.canRename)
  const menuItems: MenuItem[] = [
    ...(canRename ? [{ label: 'Rename', onSelect: () => setRenaming('menu') }] : []),
    ...(mine ? [{ label: idea.withdrawn ? 'Put it back' : 'I changed my mind', onSelect: () => void setWithdrawn(!idea.withdrawn) }] : []),
  ]

  // An empty thread says so only where there's no box to write in; the box's prompt says it already.
  const bubbles = (list: CommentView[], noun: 'comment' | 'note', empty: string | null): ReactNode =>
    list.length === 0 ? (
      thread.isError || !empty ? null : thread.data ? <p className="idea-empty">{empty}</p> : null
    ) : (
      <div className="idea-thread">
        {list.map((c) => (
          <CommentBubble key={c.id} comment={c} noun={noun} readOnly={readOnly || gone} onChanged={refresh} onRemoved={() => onRemoved(noun)} onGone={refresh} />
        ))}
      </div>
    )

  // A deleted idea says so once; its thread failing to load too is the same news.
  const threadProblem = thread.isError && !gone && (
    <div className="idea-problem">
      <p role="alert">We couldn't load the {mine ? 'notes' : 'thread'}.</p>
      <Button onClick={() => void thread.refetch()}>Try again</Button>
    </div>
  )

  return (
    <>
      <PaperHeader
        pattern={paperForId(context.recipient.id)}
        ribbonAt={80}
        ribbonColor={ribbonFor(context.recipient.id).ribbon}
        back={gone ? undefined : { to: eventPath, label: `Back to ${context.eventTitle}` }}
      />
      <main id="main" className="idea page-body">
        {gone && (
          <div className="idea-gone" role="alert">
            <p>This idea was deleted</p>
            <p>What you wrote is still here to copy.</p>
            <LinkButton to={eventPath}>Back to {context.eventTitle}</LinkButton>
          </div>
        )}

        <div className="idea-head">
          <div className="idea-head-row">
            <IdeaTitle
              ideaId={ideaId}
              eventId={context.eventId}
              title={idea.title}
              sunk={sunk}
              editing={!!renaming && canRename}
              onEdit={canRename ? () => setRenaming('pencil') : undefined}
              pencilRef={pencil}
              onDone={() => setRenaming(null)}
              onGone={refresh}
            />
            {!readOnly && !gone && !(renaming && canRename) && (
              <IdeaMenu
                title={idea.title}
                triggerRef={menuButton}
                items={menuItems}
                remove={canDelete ? { variant: mine ? 'recipient' : 'group', ideaId, onDeleted: () => navigate(eventPath, { state: { focusHeading: true, ...DROP_DRAFTS } }) } : undefined}
              />
            )}
          </div>
          <div className="idea-for">
            <span>{subtitle}</span>
            {idea.withdrawn && <span className="tag tag-mind">{mine ? 'You' : recipient} changed {mine ? 'your' : 'their'} mind</span>}
          </div>
          {explainer && (
            <p className="idea-private">
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
                <rect x="3" y="7" width="10" height="7.5" rx="1.5" />
                <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
              </svg>
              {explainer}
            </p>
          )}
        </div>
        {!detail && event.isError && !absent && (
          <p className="idea-explainer">We couldn't check this event, so nothing can be changed here. Reload to try again.</p>
        )}
        <FormError>{problem}</FormError>

        {group && !gone && <DecisionPanel idea={group} eventId={context.eventId} candidates={candidates} readOnly={readOnly} />}

        {showNotes && (
          <section className="idea-section" aria-labelledby={notesId}>
            <h2 id={notesId}>{mine ? 'Your notes' : 'Notes'}</h2>
            {threadProblem}
            {bubbles(thread.data?.notes ?? [], 'note', mine ? 'Add notes for the group, like a size or a color.' : 'No notes yet.')}
            {mine && (!readOnly || gone) && (
              <Composer ideaId={ideaId} kind="note" fieldRef={noteField} gone={gone} onPosted={refresh} onGone={onGone} onDraft={onDraft} />
            )}
          </section>
        )}
        {!mine && (
          <section className="idea-section" aria-labelledby={commentsId}>
            <h2 id={commentsId}>Comments</h2>
            {threadProblem}
            {bubbles(thread.data?.comments ?? [], 'comment', readOnly && !gone ? 'No comments yet.' : null)}
            {(!readOnly || gone) && (
              <Composer ideaId={ideaId} kind="comment" fieldRef={commentField} gone={gone} onPosted={refresh} onGone={onGone} onDraft={onDraft} />
            )}
            {group && !gone && !readOnly && <SubscribeToggle ideaId={ideaId} />}
          </section>
        )}
      </main>
    </>
  )
}
