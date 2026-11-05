import { useQuery } from '@tanstack/react-query'
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent, type SyntheticEvent } from 'react'
import { api, ApiError } from '../lib/api'
import { isNotFound, taggableQuery, type Taggable } from '../lib/idea'
import { photoProblem, uploadPhoto, PHOTO_TYPES } from '../lib/photos'
import { Button } from './Button'
import { FormError } from './FormError'
import { MentionMenu, optionId } from './MentionMenu'
import './Composer.css'

type Kind = 'comment' | 'note'

const WORDS: Record<Kind, { label: string; button: string; placeholder: string; reason: (name: string) => string }> = {
  comment: {
    label: 'Add a comment',
    button: 'Post comment',
    placeholder: 'Write a comment. Type @ to tag someone.',
    reason: (name) => `${name} can't see these comments, so you can't tag ${name} here.`,
  },
  note: {
    label: 'Add a note',
    button: 'Add note',
    placeholder: 'Write a note. Type @ to tag someone.',
    reason: (name) => `${name} can't be tagged here.`,
  },
}

type Attachment = { key: string; file: File; url: string }

type Props = {
  ideaId: string
  kind: Kind
  // The idea was deleted: the draft stays to be copied, but nothing more can be posted.
  gone: boolean
  onPosted: () => void
  // The server says the idea no longer exists.
  onGone: () => void
  // Whether there is something typed or attached, so the page can tell a draft is at stake.
  onDraft: (has: boolean) => void
}

// What the @ before the caret is asking for, if anything.
const MENTION = /(^|\s)@([^\s@]{0,40})$/

// Text, photos and @ tags for a comment or note. Everything here is local: a refetch of the thread
// or the idea can't touch what is being written.
export function Composer({ ideaId, kind, gone, onPosted, onGone, onDraft }: Props) {
  const words = WORDS[kind]
  const listId = useId()
  const field = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const caretTo = useRef<number | null>(null)
  const uploaded = useRef(new Map<string, string>())
  const [text, setText] = useState('')
  const [caret, setCaret] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [activeId, setActiveId] = useState<string | undefined>()
  const [tags, setTags] = useState<{ id: string; name: string }[]>([])
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [photoError, setPhotoError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const taggable = useQuery({ ...taggableQuery(ideaId), enabled: !gone })

  const mention = MENTION.exec(text.slice(0, caret))
  const query = mention?.[2].toLowerCase() ?? ''
  const options = useMemo(() => {
    if (!mention || dismissed) return []
    const starts = (name: string) => name.toLowerCase().split(/\s+/).some((w) => w.startsWith(query))
    return (taggable.data?.people ?? []).filter((p) => starts(p.name))
  }, [mention, dismissed, query, taggable.data])
  const open = options.length > 0 && !gone
  const active = open ? (options.find((p) => p.id === activeId) ?? options.find((p) => !p.blocked) ?? options[0]) : undefined

  useEffect(() => {
    onDraft(text.trim() !== '' || attachments.length > 0)
  }, [text, attachments.length, onDraft])

  useEffect(() => {
    const url = attachments.map((a) => a.url)
    return () => url.forEach((u) => URL.revokeObjectURL(u))
  }, [attachments])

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
    const inserted = `@${person.name} `
    setText(text.slice(0, start) + inserted + text.slice(caret))
    setTags((t) => (t.some((x) => x.id === person.id) ? t : [...t, { id: person.id, name: person.name }]))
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

  function addPhotos(e: ChangeEvent<HTMLInputElement>) {
    const chosen = [...(e.target.files ?? [])]
    e.target.value = ''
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
    uploaded.current.delete(key)
    setAttachments((a) => a.filter((x) => x.key !== key))
    setPhotoError(null)
  }

  const canPost = text.trim() !== '' || attachments.length > 0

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
      const taggedIds = tags.filter((t) => text.includes(`@${t.name}`)).map((t) => t.id)
      await api(`/api/ideas/${ideaId}/comments`, { method: 'POST', json: { body: text.trim(), imagePaths, taggedIds } })
      setText('')
      setCaret(0)
      setTags([])
      setAttachments([])
      uploaded.current.clear()
      setPhotoError(null)
      setBusy(false)
      field.current?.focus()
      onPosted()
    } catch (err) {
      setBusy(false)
      if (isNotFound(err)) onGone()
      else setError(err instanceof ApiError && err.status < 500 ? err.message : "We couldn't post that. Your text and photos are still here.")
    }
  }

  return (
    <div className="composer">
      <label htmlFor={`${listId}-field`} className="composer-label">
        {words.label}
      </label>
      {open && (
        <MentionMenu id={listId} people={options} activeId={active?.id} reason={words.reason} onPick={pick} />
      )}
      <textarea
        id={`${listId}-field`}
        ref={field}
        rows={3}
        value={text}
        readOnly={busy || gone}
        placeholder={words.placeholder}
        aria-autocomplete="list"
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active ? optionId(listId, active.id) : undefined}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onKeyUp={trackCaret}
        onClick={trackCaret}
        onSelect={trackCaret}
      />
      {attachments.length > 0 && (
        <ul className="composer-photos" aria-label="Photos to post">
          {attachments.map((a) => (
            <li key={a.key}>
              <img src={a.url} alt={a.file.name} />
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
          <Button variant="secondary" disabled={busy} onClick={() => picker.current?.click()}>
            Attach a photo
          </Button>
          <input ref={picker} type="file" hidden multiple accept={PHOTO_TYPES.join(',')} onChange={addPhotos} />
        </div>
      )}
    </div>
  )
}
