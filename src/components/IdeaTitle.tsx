import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { api, ApiError } from '../lib/api'
import { ideaKey, refreshIdea, withChange, type IdeaPage } from '../lib/idea'
import { Button } from './Button'
import { FormError } from './FormError'
import './IdeaTitle.css'

type Props = {
  ideaId: string
  eventId: string
  title: string
  // Struck through: set aside by its recipient, or by a No.
  sunk: boolean
  canRename: boolean
  onGone: () => void
}

// The idea's title, which those who may can rename in place.
export function IdeaTitle({ ideaId, eventId, title, sunk, canRename, onGone }: Props) {
  const queryClient = useQueryClient()
  const label = useId()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(title)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)

  // In: the box takes focus. Out: the Rename button gets it back.
  useEffect(() => {
    if (editing) input.current?.focus()
    else if (wasEditing.current) button.current?.focus()
    wasEditing.current = editing
  }, [editing])

  function close() {
    setEditing(false)
    setError(null)
  }

  async function save() {
    const next = draft.replace(/\s+/g, ' ').trim()
    if (!next) {
      setError('Enter a title.')
      input.current?.focus()
      return
    }
    if (next === title) return close()
    setBusy(true)
    setError(null)
    try {
      await api(`/api/ideas/${ideaId}`, { method: 'PATCH', json: { title: next } })
      queryClient.setQueryData<IdeaPage>(ideaKey(ideaId), (page) => withChange(page, { title: next }))
      void refreshIdea(queryClient, ideaId, eventId)
      setEditing(false)
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) onGone()
      else setError(err instanceof ApiError && err.status < 500 ? err.message : "We couldn't rename that. Try again.")
      input.current?.focus()
    } finally {
      setBusy(false)
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter') {
      e.preventDefault()
      void save()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      close()
    }
  }

  return (
    <div className="idea-title">
      <div className="idea-title-row">
        <h1 className={sunk ? 'idea-title-sunk' : undefined}>{title}</h1>
        {canRename && !editing && (
          <Button
            ref={button}
            variant="secondary"
            onClick={() => {
              setDraft(title)
              setEditing(true)
            }}
          >
            Rename
          </Button>
        )}
      </div>
      {editing && (
        <div className="idea-title-edit">
          <label htmlFor={`${label}-input`} className="visually-hidden">
            Idea title
          </label>
          <input
            id={`${label}-input`}
            ref={input}
            type="text"
            value={draft}
            maxLength={200}
            aria-invalid={error ? true : undefined}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <FormError>{error}</FormError>
          <div className="idea-title-actions">
            <Button busy={busy} onClick={() => void save()}>
              Save
            </Button>
            <Button variant="secondary" disabled={busy} onClick={close}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
