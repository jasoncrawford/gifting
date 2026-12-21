import { useEffect, useId, useRef, useState } from 'react'
import { api, ApiError } from '../lib/api'
import type { CommentView } from '../lib/idea'
import { linkify } from '../lib/linkify'
import { useNames } from '../lib/names'
import { useKeepDraft, useKeptDraft } from '../lib/drafts'
import { useDraft } from '../lib/unsaved'
import { Avatar } from './Avatar'
import { Button } from './Button'
import { FormError } from './FormError'
import './CommentBubble.css'

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString()

// The time of day for today's, else the date: "3:42 PM", "Nov 1", "Nov 1, 2025".
function whenLabel(iso: string, now = new Date()): string {
  const at = new Date(iso)
  if (sameDay(at, now)) return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(at)
  const year = at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' as const }
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', ...year }).format(at)
}

// A signed photo address lasts an hour; one older than this is swapped for the fresh one on the next fetch.
const PHOTO_REFRESH_MS = 40 * 60 * 1000

// A photo that keeps the address it first loaded with, so a refetch of the thread (which signs new
// addresses) doesn't make the browser load it again. The box is sized before it loads, so nothing moves.
function Photo({ image, alt }: { image: CommentView['images'][number]; alt: string }) {
  const [shown, setShown] = useState({ url: image.url, at: Date.now() })
  if (image.url !== shown.url && Date.now() - shown.at > PHOTO_REFRESH_MS) setShown({ url: image.url, at: Date.now() })
  // The kept address stopped working: take the newest.
  const swap = () => image.url !== shown.url && setShown({ url: image.url, at: Date.now() })
  return <img src={shown.url} alt={alt} loading="lazy" onError={swap} />
}

type Props = {
  comment: CommentView
  // What it is called to its writer: the recipient's own are notes, and say nothing about comments.
  noun: 'comment' | 'note'
  // Past occurrences can't be changed.
  readOnly: boolean
  // Called after the thread has changed, to refresh what depends on it.
  onChanged: () => void
  // The comment was deleted by its author.
  onRemoved: () => void
  onGone: () => void
}

type Mode = 'read' | 'edit' | 'confirm'

// One comment: avatar, name, time, text with links, photos, and for its author edit and delete.
export function CommentBubble({ comment, noun, readOnly, onChanged, onRemoved, onGone }: Props) {
  const draftKey = `edit:${comment.id}`
  // An edit kept from before the page was lost opens again as it was.
  const kept = useKeptDraft<string>(draftKey)
  const [mode, setMode] = useState<Mode>(kept !== undefined && comment.mine && !readOnly ? 'edit' : 'read')
  // The thread can arrive before the event says whether it can be changed: the edit opens once it can.
  const restoreLater = useRef(kept !== undefined && comment.mine && readOnly)
  useEffect(() => {
    if (!restoreLater.current || readOnly) return
    restoreLater.current = false
    setMode('edit')
  }, [readOnly])
  const [draft, setDraft] = useState(kept ?? comment.body)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const deleteButton = useRef<HTMLButtonElement>(null)
  const keepButton = useRef<HTMLButtonElement>(null)
  const returnTo = useRef<'edit' | 'delete' | null>(null)
  const nameId = useId()
  const author = useNames()(comment.author)
  useDraft(mode === 'edit' && draft !== comment.body)
  useKeepDraft(draftKey, mode === 'edit' && draft !== comment.body ? draft : null)

  useEffect(() => {
    if (mode === 'edit') editor.current?.focus()
    else if (mode === 'confirm') keepButton.current?.focus()
    else if (returnTo.current === 'edit') editButton.current?.focus()
    else if (returnTo.current === 'delete') deleteButton.current?.focus()
    if (mode === 'read') returnTo.current = null
  }, [mode])

  async function run(work: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) onGone()
      else setError(err instanceof ApiError && err.status < 500 ? err.message : "That didn't work. Try again.")
    } finally {
      setBusy(false)
    }
  }

  const save = () =>
    run(async () => {
      await api(`/api/comments/${comment.id}`, { method: 'PATCH', json: { body: draft.trim() } })
      returnTo.current = 'edit'
      setMode('read')
      onChanged()
    })

  const remove = () =>
    run(async () => {
      await api(`/api/comments/${comment.id}`, { method: 'DELETE' })
      onRemoved()
    })

  const note = noun === 'note'
  return (
    <article className="bubble-row" aria-labelledby={nameId}>
      <Avatar person={comment.author} size={32} />
      <div className={note ? 'bubble bubble-note' : 'bubble'}>
        <div className="bubble-head">
          <strong id={nameId}>{author}</strong>
          <time dateTime={comment.createdAt}>{whenLabel(comment.createdAt)}</time>
          {comment.editedAt && <span className="bubble-edited">edited</span>}
        </div>

        {mode === 'edit' ? (
          <div className="bubble-edit">
            <label className="visually-hidden" htmlFor={`${nameId}-edit`}>
              Edit {noun}
            </label>
            <textarea id={`${nameId}-edit`} ref={editor} rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} />
            <FormError>{error}</FormError>
            <div className="bubble-actions">
              <Button busy={busy} disabled={draft.trim() === '' && comment.images.length === 0} onClick={() => void save()}>
                Save
              </Button>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  returnTo.current = 'edit'
                  setDraft(comment.body)
                  setError(null)
                  setMode('read')
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <>
            {comment.body && <p className="bubble-text">{linkify(comment.body)}</p>}
            {comment.images.length > 0 && (
              <div className="bubble-photos">
                {comment.images.map((image) => (
                  <Photo key={image.id} image={image} alt={`Photo from ${author}`} />
                ))}
              </div>
            )}
          </>
        )}

        {mode === 'confirm' && (
          <div className="bubble-confirm">
            <p>Delete this {noun}?</p>
            <FormError>{error}</FormError>
            <div className="bubble-actions">
              <Button busy={busy} onClick={() => void remove()}>
                Delete {noun}
              </Button>
              <Button
                ref={keepButton}
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  returnTo.current = 'delete'
                  setError(null)
                  setMode('read')
                }}
              >
                Keep it
              </Button>
            </div>
          </div>
        )}
      </div>
      {comment.mine && !readOnly && mode === 'read' && (
        <div className="bubble-tools">
          <button ref={editButton} type="button" className="bubble-tool" onClick={() => { setDraft(comment.body); setMode('edit') }}>
            Edit
          </button>
          <button ref={deleteButton} type="button" className="bubble-tool" onClick={() => setMode('confirm')}>
            Delete
          </button>
        </div>
      )}
    </article>
  )
}
