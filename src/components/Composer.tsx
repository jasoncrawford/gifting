import { useQuery } from '@tanstack/react-query'
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent, type RefObject, type SyntheticEvent } from 'react'
import { api, ApiError } from '../lib/api'
import { isNotFound, taggableQuery, type Taggable } from '../lib/idea'
import { useNames } from '../lib/names'
import { photoProblem, uploadPhoto, PHOTO_TYPES } from '../lib/photos'
import { useKeepDraft, useKeptDraft } from '../lib/drafts'
import { useDraft } from '../lib/unsaved'
import { Button } from './Button'
import { FormError } from './FormError'
import { MentionMenu, optionId } from './MentionMenu'
import './Composer.css'

type Kind = 'comment' | 'note'

const WORDS: Record<Kind, { label: string; button: string; placeholder: string }> = {
  comment: { label: 'Add a comment', button: 'Post comment', placeholder: 'Write a comment. Type @ to tag someone.' },
  note: { label: 'Add a note', button: 'Add note', placeholder: 'Write a note. Type @ to tag someone.' },
}

// Only a comment's composer can list someone who can't be tagged: the recipient, who can't see the comments.
const blockedReason = () => "Can't see these comments"

type Attachment = { key: string; file: File; url: string }

// What is kept on the device until the comment is posted, photos and all. The token goes with it, so
// posting a kept draft whose first post did arrive gives back that comment, not a second one.
type Kept = { text: string; tags: { id: string; name: string }[]; photos: { key: string; file: File }[]; token: string }

type Props = {
  ideaId: string
  kind: Kind
  // The text box, for the page to put the keyboard back in after a delete.
  fieldRef: RefObject<HTMLTextAreaElement | null>
  // The idea was deleted: the draft stays to be copied, but nothing more can be posted.
  gone: boolean
  onPosted: () => void
  // The server says the idea no longer exists.
  onGone: () => void
  // Whether there is something typed or attached, so the page can tell a draft is at stake.
  onDraft: (has: boolean) => void
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Whether @Name is in the text as a whole word, so @Samantha doesn't count as @Sam.
function isTagged(text: string, name: string): boolean {
  return new RegExp(`(^|[^\\p{L}\\p{N}_])@${escape(name)}(?![\\p{L}\\p{N}_])`, 'u').test(text)
}

// What the @ before the caret is asking for, if anything.
const MENTION = /(^|\s)@([^\s@]{0,40})$/

// Text, photos and @ tags for a comment or note. Everything here is local: a refetch of the thread
// or the idea can't touch what is being written.
export function Composer({ ideaId, kind, fieldRef: field, gone, onPosted, onGone, onDraft }: Props) {
  const words = WORDS[kind]
  const listId = useId()
  const picker = useRef<HTMLInputElement>(null)
  const caretTo = useRef<number | null>(null)
  const uploaded = useRef(new Map<string, string>())
  const draftKey = `${kind}:${ideaId}`
  const kept = useKeptDraft<Kept>(draftKey)
  // One per draft: posting it again after a lost answer gives back the first comment, not a second.
  const draftToken = useRef(kept?.token ?? crypto.randomUUID())
  const current = useRef<Attachment[]>([])
  const [text, setText] = useState(kept?.text ?? '')
  const [caret, setCaret] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [activeId, setActiveId] = useState<string | undefined>()
  const [tags, setTags] = useState(kept?.tags ?? [])
  // Restored photos get their previews once mounted (below), so a remount can't leave them revoked.
  const [attachments, setAttachments] = useState<Attachment[]>(() => (kept?.photos ?? []).map((p) => ({ ...p, url: '' })))
  const [photoError, setPhotoError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const label = useNames()
  const taggable = useQuery({ ...taggableQuery(ideaId), enabled: !gone })

  const mention = MENTION.exec(text.slice(0, caret))
  const query = mention?.[2].toLowerCase() ?? ''
  const options = useMemo(() => {
    if (!mention || dismissed) return []
    const starts = (name: string) => name.toLowerCase().split(/\s+/).some((w) => w.startsWith(query))
    // Whoever can't be tagged goes last, so the first choice is always one that can be made.
    // Either name will find someone: "Bob" or "Robert Smith".
    const found = (taggable.data?.people ?? []).filter((p) => starts(p.name) || starts(label(p)))
    return [...found.filter((p) => !p.blocked), ...found.filter((p) => p.blocked)]
  }, [mention, dismissed, query, taggable.data, label])
  const open = options.length > 0 && !gone
  const active = open ? (options.find((p) => p.id === activeId) ?? options.find((p) => !p.blocked) ?? options[0]) : undefined

  useEffect(() => {
    onDraft(text.trim() !== '' || attachments.length > 0)
  }, [text, attachments.length, onDraft])

  // Photos still attached when the composer goes away.
  useEffect(() => {
    current.current = attachments
  }, [attachments])
  useEffect(() => {
    setAttachments((all) => (all.some((a) => !a.url) ? all.map((a) => (a.url ? a : { ...a, url: URL.createObjectURL(a.file) })) : all))
    return () => current.current.forEach((a) => a.url && URL.revokeObjectURL(a.url))
  }, [])

  // The highlighted option stays in view as the arrows move through a long list.
  useEffect(() => {
    if (active) document.getElementById(optionId(listId, active.id))?.scrollIntoView({ block: 'nearest' })
  }, [active, listId])

  // After a pick the caret goes just past the inserted name.
  useEffect(() => {
    if (caretTo.current === null) return
    field.current?.setSelectionRange(caretTo.current, caretTo.current)
    caretTo.current = null
  })

  function onChange(e: ChangeEvent<HTMLTextAreaElement>) {
    setText(e.target.value)
    setCaret(e.target.selectionStart)
    setDismissed(false)
  }

  const trackCaret = (e: SyntheticEvent<HTMLTextAreaElement>) => setCaret(e.currentTarget.selectionStart)

  function pick(person: Taggable) {
    if (!mention) return
    const start = caret - mention[2].length - 1
    const name = label(person)
    const inserted = `@${name} `
    setText(text.slice(0, start) + inserted + text.slice(caret))
    setTags((t) => (t.some((x) => x.id === person.id) ? t : [...t, { id: person.id, name }]))
    caretTo.current = start + inserted.length
    setCaret(start + inserted.length)
    setActiveId(undefined)
    field.current?.focus()
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || !open || !active) return
    const at = options.findIndex((p) => p.id === active.id)
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = options[Math.min(options.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)))]
      setActiveId(next.id)
    } else if (e.key === 'Enter' && !active.blocked) {
      e.preventDefault()
      pick(active)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setDismissed(true)
    }
  }

  const [dragging, setDragging] = useState(false)

  function addPhotos(e: ChangeEvent<HTMLInputElement>) {
    const chosen = [...(e.target.files ?? [])]
    e.target.value = ''
    addFiles(chosen)
  }

  // A pasted image, or one dropped on the box, joins the photos the same way a chosen one does.
  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const images = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'))
    if (images.length === 0 || busy || gone) return
    e.preventDefault()
    addFiles(images)
  }

  const carriesFiles = (e: DragEvent) => [...e.dataTransfer.types].includes('Files')

  function onDragOver(e: DragEvent<HTMLDivElement>) {
    if (!carriesFiles(e) || busy || gone) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setDragging(true)
  }

  function onDrop(e: DragEvent<HTMLDivElement>) {
    if (!carriesFiles(e)) return
    e.preventDefault()
    setDragging(false)
    if (busy || gone) return
    addFiles([...e.dataTransfer.files])
    field.current?.focus()
  }

  function addFiles(chosen: File[]) {
    const added: Attachment[] = []
    let problem: string | null = null
    for (const file of chosen) {
      const why = photoProblem(file, attachments.length + added.length)
      if (why) problem ??= why
      else added.push({ key: crypto.randomUUID(), file, url: URL.createObjectURL(file) })
    }
    setPhotoError(problem)
    if (added.length > 0) setAttachments((a) => [...a, ...added])
  }

  function removePhoto(key: string) {
    const removed = attachments.find((a) => a.key === key)
    if (removed) URL.revokeObjectURL(removed.url)
    uploaded.current.delete(key)
    setAttachments((a) => a.filter((x) => x.key !== key))
    setPhotoError(null)
  }

  const canPost = text.trim() !== '' || attachments.length > 0
  // Kept even once the idea is gone: the text is still there to be copied.
  useDraft(canPost)
  useKeepDraft(
    draftKey,
    canPost ? { text, tags, photos: attachments.map(({ key, file }) => ({ key, file })), token: draftToken.current } : null,
  )

  async function post() {
    if (busy || gone || !canPost) return
    setBusy(true)
    setError(null)
    try {
      const imagePaths: string[] = []
      for (const a of attachments) {
        // A photo that already went up isn't sent again on a retry.
        let path = uploaded.current.get(a.key)
        if (!path) {
          path = await uploadPhoto(ideaId, a.file)
          uploaded.current.set(a.key, path)
        }
        imagePaths.push(path)
      }
      // Only people whose @Name is still in the text are tagged.
      const taggedIds = tags.filter((t) => isTagged(text, t.name)).map((t) => t.id)
      await api(`/api/ideas/${ideaId}/comments`, {
        method: 'POST',
        json: { body: text.trim(), imagePaths, taggedIds, clientToken: draftToken.current },
      })
      attachments.forEach((a) => URL.revokeObjectURL(a.url))
      setText('')
      setCaret(0)
      setTags([])
      setAttachments([])
      uploaded.current.clear()
      draftToken.current = crypto.randomUUID()
      setPhotoError(null)
      setBusy(false)
      field.current?.focus()
      onPosted()
    } catch (err) {
      setBusy(false)
      if (isNotFound(err)) onGone()
      else if (err instanceof ApiError && err.status < 500) {
        // The server refused the draft as sent. A path it already judged mustn't be reused to repeat that.
        uploaded.current.clear()
        setError(err.message)
      } else setError("We couldn't post that. Your text and photos are still here.")
    }
  }

  return (
    <div
      className={dragging ? 'composer composer-dropping' : 'composer'}
      onDragOver={onDragOver}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDragging(false)}
      onDrop={onDrop}
    >
      <label htmlFor={`${listId}-field`} className="visually-hidden">
        {words.label}
      </label>
      <div className="composer-field">
        {open && (
          <MentionMenu id={listId} people={options} activeId={active?.id} reason={blockedReason} onPick={pick} />
        )}
        <textarea
          id={`${listId}-field`}
          ref={field}
          rows={1}
          value={text}
          readOnly={busy || gone}
          placeholder={words.placeholder}
          aria-describedby={`${listId}-hint`}
          aria-autocomplete="list"
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && active ? optionId(listId, active.id) : undefined}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onKeyUp={trackCaret}
          onClick={trackCaret}
          onSelect={trackCaret}
          onPaste={onPaste}
        />
      </div>
      {attachments.length > 0 && (
        <ul className="composer-photos" aria-label="Photos to post">
          {attachments.map((a) => (
            <li key={a.key}>
              {a.url && <img src={a.url} alt={a.file.name} />}
              {!gone && (
                <button type="button" className="composer-photo-remove" aria-label={`Remove ${a.file.name}`} disabled={busy} onClick={() => removePhoto(a.key)}>
                  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                    <path d="M2 2l10 10M12 2L2 12" />
                  </svg>
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <FormError>{photoError}</FormError>
      {error && (
        <div className="composer-error" role="alert">
          <p>{error}</p>
          <Button variant="secondary" busy={busy} onClick={() => void post()}>
            Try again
          </Button>
        </div>
      )}
      {!gone && (
        <div className="composer-actions">
          <Button busy={busy} disabled={!canPost} onClick={() => void post()}>
            {words.button}
          </Button>
          <button type="button" className="composer-attach" disabled={busy} onClick={() => picker.current?.click()}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
              <rect x="1.5" y="3" width="13" height="10.5" rx="2" />
              <circle cx="5.5" cy="7" r="1.3" />
              <path d="M14.5 11l-3.5-3.5L4 13.5" />
            </svg>
            Attach a photo
          </button>
          <input ref={picker} type="file" hidden multiple accept={PHOTO_TYPES.join(',')} onChange={addPhotos} />
          <span id={`${listId}-hint`} className="visually-hidden">
            Or paste or drop a photo into the box.
          </span>
        </div>
      )}
    </div>
  )
}
