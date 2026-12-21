import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { ApiError } from '../lib/api'
import { useKeepDraft, useKeptDraft } from '../lib/drafts'
import { useDraft } from '../lib/unsaved'
import { Button } from './Button'
import { FormError } from './FormError'
import './TitleEditor.css'

// Where a rename of the idea is kept until it is saved. One per idea, wherever it was renamed from.
export const renameDraftKey = (ideaId: string) => `rename:${ideaId}`

// Whether a rename of the idea was kept from before the page was lost: if so, renaming starts open.
export function useKeptRename(ideaId: string): boolean {
  return useKeptDraft<string>(renameDraftKey(ideaId)) !== undefined
}

type Props = {
  ideaId: string
  title: string
  // Sets the box like the title it replaces.
  className: string
  // Saves a changed title. A 404 means the idea is gone, and goes to `onGone`.
  onSave: (title: string) => Promise<void>
  // Saved, unchanged or cancelled.
  onDone: () => void
  onGone: () => void
}

// A text box that takes an idea's title's place while it is renamed. Enter saves, Escape cancels.
export function TitleEditor({ ideaId, title, className, onSave, onDone, onGone }: Props) {
  const id = useId()
  // Starts from the title it opened on (or the rename kept from before): one changed by someone else
  // mid-edit doesn't wipe the draft.
  const kept = useKeptDraft<string>(renameDraftKey(ideaId))
  const [draft, setDraft] = useState(kept ?? title)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const changed = draft.replace(/\s+/g, ' ').trim() !== title
  useDraft(changed)
  useKeepDraft(renameDraftKey(ideaId), changed ? draft : null)

  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])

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
      await onSave(next)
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
      // Not the menu's or a dialog's Escape too.
      e.preventDefault()
      e.stopPropagation()
      onDone()
    }
  }

  return (
    <div className={`title-editor ${className}`}>
      <label htmlFor={id} className="visually-hidden">
        Idea title
      </label>
      <input
        id={id}
        ref={input}
        type="text"
        value={draft}
        maxLength={200}
        enterKeyHint="done"
        aria-invalid={error ? true : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <FormError>{error}</FormError>
      <div className="title-editor-actions">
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
