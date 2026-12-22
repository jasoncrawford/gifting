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
  // `token` is one per draft, kept with it: sending the draft again gives back the first idea.
  onAdd: (title: string, token: string) => Promise<void>
}

// What is in the box, or an add not yet answered, with the token for its draft.
type Line = { text: string; token: string }
// Older drafts were kept as the bare text.
const keptLine = (kept: Line | string | undefined): Line | undefined =>
  typeof kept === 'string' ? { text: kept, token: crypto.randomUUID() } : kept

// A line at the end of a list. Enter adds what was typed, empties the box at once and leaves the
// cursor there for the next one, so typing never waits on the server. If an add fails, its text
// comes back to the box (unless something new is already there) and a retry is offered. What is typed
// is kept on the device, and so is an add until it is answered: if the page is lost first, the box
// starts from it. Each line keeps its draft's token, so an add that was made but never answered,
// sent again, gives back the idea it made instead of a second one.
export function InlineAdd({ label, id, ref, onAdd }: Props) {
  const errorId = useId()
  const input = useRef<HTMLInputElement | null>(null)
  const draftKey = `add:${useLocation().pathname}#${id}`
  const kept = keptLine(useKeptDraft<Line | string>(draftKey))
  const [text, setText] = useState(kept?.text ?? '')
  // The token for what is in the box. A new one once it is sent.
  const token = useRef(kept?.token ?? crypto.randomUUID())
  const [failed, setFailed] = useState<{ title: string; token: string; message: string } | null>(null)
  const [retrying, setRetrying] = useState(false)
  // Adds sent and not yet answered.
  const [sending, setSending] = useState<Line[]>([])
  useDraft(text.trim() !== '')
  // The box holds one line: what is typed, else the oldest add still unanswered.
  useKeepDraft(draftKey, text.trim() ? { text, token: token.current } : (sending[0] ?? null))

  function attach(el: HTMLInputElement | null) {
    input.current = el
    if (typeof ref === 'function') ref(el)
    else if (ref) ref.current = el
  }

  async function send(line: Line) {
    setSending((s) => [...s, line])
    try {
      await onAdd(line.text, line.token)
      setFailed(null)
    } catch (err) {
      const message = err instanceof ApiError && err.status < 500 ? err.message : "We couldn't add that idea. Try again."
      setFailed({ title: line.text, token: line.token, message })
      setText((now) => {
        if (now.trim() !== '') return now
        // Back in the box, with its token: it may have been made.
        token.current = line.token
        return line.text
      })
    } finally {
      setSending((s) => s.filter((l) => l !== line))
    }
  }

  function add() {
    const title = text.trim()
    if (!title) return
    const line = { text: title, token: token.current }
    token.current = crypto.randomUUID()
    setText('')
    void send(line)
  }

  async function retry() {
    if (!failed) return
    const { title } = failed
    setRetrying(true)
    setFailed(null)
    // The button is about to go; the cursor goes back to the box.
    input.current?.focus()
    setText((now) => (now.trim() === title ? '' : now))
    // What is left in the box is a new draft from here on.
    if (token.current === failed.token) token.current = crypto.randomUUID()
    await send({ text: title, token: failed.token })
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
