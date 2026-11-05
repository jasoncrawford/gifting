import { useId, useState, type KeyboardEvent, type Ref } from 'react'
import { ApiError } from '../lib/api'
import { Button } from './Button'
import './InlineAdd.css'

type Props = {
  // Names the box, for screen readers: "Add an idea for Ruth".
  label: string
  id?: string
  ref?: Ref<HTMLInputElement>
  onAdd: (title: string) => Promise<void>
}

// A line at the end of a list. Enter adds what was typed and leaves the cursor here for the next
// one. If it fails, the text stays and a retry is offered.
export function InlineAdd({ label, id, ref, onAdd }: Props) {
  const errorId = useId()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function add() {
    const title = text.trim()
    if (!title || busy) return
    setBusy(true)
    setError(null)
    try {
      await onAdd(title)
      setText('')
    } catch (err) {
      setError(err instanceof ApiError && err.status < 500 ? err.message : "We couldn't add that idea. Try again.")
    } finally {
      setBusy(false)
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
    e.preventDefault()
    void add()
  }

  return (
    <div className="inline-add">
      <label>
        <span className="visually-hidden">{label}</span>
        <input
          id={id}
          ref={ref}
          type="text"
          placeholder={label}
          autoComplete="off"
          value={text}
          // Read-only rather than disabled while it saves, so the cursor stays put.
          readOnly={busy}
          aria-busy={busy || undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
        />
      </label>
      {error && (
        <div className="inline-add-error" role="alert" id={errorId}>
          <p>{error}</p>
          <Button variant="secondary" busy={busy} onClick={() => void add()}>
            Try again
          </Button>
        </div>
      )}
    </div>
  )
}
