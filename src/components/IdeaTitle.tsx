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
  // Renaming, started from the idea's menu. The box takes the title's place.
  editing: boolean
  onDone: () => void
  onGone: () => void
}

// The idea's title, which turns into a text box where it stands while it is being renamed.
export function IdeaTitle({ ideaId, eventId, title, sunk, editing, onDone, onGone }: Props) {
  const queryClient = useQueryClient()
  const label = useId()
  const [draft, setDraft] = useState(title)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!editing) return
    setDraft(title)
    setError(null)
    input.current?.focus()
    input.current?.select()
    // Only when editing starts: a title changed by someone else mid-edit doesn't wipe the draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing])

  async function save() {
    const next = draft.replace(/\s+/g, ' ').trim()
    if (!next) {
      setError('Enter a title.')
      input.current?.focus()
      return
    }
    if (next === title) return onDone()
    setBusy(true)
    setError(null)
    try {
      await api(`/api/ideas/${ideaId}`, { method: 'PATCH', json: { title: next } })
      queryClient.setQueryData<IdeaPage>(ideaKey(ideaId), (page) => withChange(page, { title: next }))
      void refreshIdea(queryClient, ideaId, eventId)
      onDone()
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
      onDone()
    }
  }

  if (!editing) return <h1 className={sunk ? 'idea-title idea-title-sunk' : 'idea-title'}>{title}</h1>
  return (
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
        <Button variant="secondary" disabled={busy} onClick={onDone}>
          Cancel
        </Button>
      </div>
    </div>
  )
}
