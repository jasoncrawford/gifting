import { useEffect, useId, useRef, useState } from 'react'
import { api, ApiError } from '../lib/api'
import type { CommentView } from '../lib/idea'
import { linkify } from '../lib/linkify'
import { Avatar } from './Avatar'
import { Button } from './Button'
import { FormError } from './FormError'
import './CommentBubble.css'

const TINTS = ['--pink', '--lilac', '--mint', '--sky']

// The same person always gets the same tint.
function tintFor(id: string): string {
  let h = 0
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return `var(${TINTS[h % TINTS.length]})`
}

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString()

// The time of day for today's, else the date: "3:42 PM", "Nov 1", "Nov 1, 2025".
function whenLabel(iso: string, now = new Date()): string {
  const at = new Date(iso)
  if (sameDay(at, now)) return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(at)
  const year = at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' as const }
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', ...year }).format(at)
}

type Props = {
  comment: CommentView
  // What it is called to its writer: the recipient's own are notes, and say nothing about comments.
  noun: 'comment' | 'note'
  // Past occurrences can't be changed.
  readOnly: boolean
  // Called after the thread has changed, to refresh what depends on it.
  onChanged: () => void
  onGone: () => void
}

type Mode = 'read' | 'edit' | 'confirm'

// One comment: avatar, name, time, text with links, photos, and for its author edit and delete.
export function CommentBubble({ comment, noun, readOnly, onChanged, onGone }: Props) {
  const [mode, setMode] = useState<Mode>('read')
  const [draft, setDraft] = useState(comment.body)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const deleteButton = useRef<HTMLButtonElement>(null)
  const returnTo = useRef<'edit' | 'delete' | null>(null)
  const nameId = useId()

  useEffect(() => {
    if (mode === 'edit') editor.current?.focus()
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
      onChanged()
    })

  const tint = comment.author.id ? tintFor(comment.author.id) : 'var(--mint)'
  return (
    <article className="bubble-row" aria-labelledby={nameId}>
      <Avatar person={comment.author} size={44} />
      <div className="bubble" style={{ ['--bubble-tint' as string]: tint }}>
        <div className="bubble-head">
          <strong id={nameId}>{comment.author.name}</strong>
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
                  <img key={image.url} src={image.url} alt={`Photo from ${comment.author.name}`} loading="lazy" />
                ))}
              </div>
            )}
          </>
        )}

        {comment.mine && !readOnly && mode === 'read' && (
          <div className="bubble-actions">
            <button ref={editButton} type="button" className="bubble-link" onClick={() => { setDraft(comment.body); setMode('edit') }}>
              Edit
            </button>
            <button ref={deleteButton} type="button" className="bubble-link" onClick={() => setMode('confirm')}>
              Delete
            </button>
          </div>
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
    </article>
  )
}
