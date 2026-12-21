import { useId, useRef, useState, type KeyboardEvent, type Ref } from 'react'
import { useLocation } from 'react-router-dom'
import { ApiError } from '../lib/api'
import { useKeepDraft, useKeptDraft } from '../lib/drafts'
import { useDraft } from '../lib/unsaved'
import { Button } from './Button'
import './InlineAdd.css'

type Props = {
  // Names the box, for screen readers: "Add an idea for Ruth".
  label: string
  // Unique on the page; with the page's address, it says where the box's draft is kept.
  id: string
  ref?: Ref<HTMLInputElement>
  onAdd: (title: string) => Promise<void>
}

// A line at the end of a list. Enter adds what was typed, empties the box at once and leaves the
// cursor there for the next one, so typing never waits on the server. If an add fails, its text
// comes back to the box (unless something new is already there) and a retry is offered. What is typed
// is kept on the device, and so is an add until it is answered: if the page is lost first, the box
// starts from it.
export function InlineAdd({ label, id, ref, onAdd }: Props) {
  const errorId = useId()
  const input = useRef<HTMLInputElement | null>(null)
  const draftKey = `add:${useLocation().pathname}#${id}`
  const [text, setText] = useState(useKeptDraft<string>(draftKey) ?? '')
  const [failed, setFailed] = useState<{ title: string; message: string } | null>(null)
  const [retrying, setRetrying] = useState(false)
  // Adds sent and not yet answered.
  const [sending, setSending] = useState<string[]>([])
  useDraft(text.trim() !== '')
  // The box holds one line: what is typed, else the oldest add still unanswered.
  useKeepDraft(draftKey, text.trim() ? text : (sending[0] ?? null))

  function attach(el: HTMLInputElement | null) {
    input.current = el
    if (typeof ref === 'function') ref(el)
    else if (ref) ref.current = el
  }

  async function send(title: string) {
    setSending((s) => [...s, title])
    try {
      await onAdd(title)
      setFailed(null)
    } catch (err) {
      const message = err instanceof ApiError && err.status < 500 ? err.message : "We couldn't add that idea. Try again."
      setFailed({ title, message })
      setText((now) => (now.trim() === '' ? title : now))
    } finally {
      setSending((s) => {
        const at = s.indexOf(title)
        return at < 0 ? s : [...s.slice(0, at), ...s.slice(at + 1)]
      })
    }
  }

  function add() {
    const title = text.trim()
    if (!title) return
    setText('')
    void send(title)
  }

  async function retry() {
    if (!failed) return
    const { title } = failed
    setRetrying(true)
    setFailed(null)
    // The button is about to go; the cursor goes back to the box.
    input.current?.focus()
    setText((now) => (now.trim() === title ? '' : now))
    await send(title)
    setRetrying(false)
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
    e.preventDefault()
    add()
  }

  return (
    <div className="inline-add">
      <label>
        <span className="visually-hidden">{label}</span>
        <input
          id={id}
          ref={attach}
          type="text"
          placeholder={label}
          autoComplete="off"
          // Without this, Chrome on Android gives the keyboard a Next (tab) key in place of Enter,
          // since the box is not in a form and other fields follow it, so there is no way to add.
          enterKeyHint="done"
          value={text}
          aria-describedby={failed ? errorId : undefined}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
        />
      </label>
      {failed && (
        <div className="inline-add-error" role="alert" id={errorId}>
          <p>{failed.message}</p>
          <Button variant="secondary" busy={retrying} onClick={() => void retry()}>
            Try again
          </Button>
        </div>
      )}
    </div>
  )
}
