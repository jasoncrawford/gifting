import { useQueryClient } from '@tanstack/react-query'
import type { Ref } from 'react'
import { api } from '../lib/api'
import { ideaKey, refreshIdea, withChange, type IdeaPage } from '../lib/idea'
import { PencilIcon } from './PencilIcon'
import { TitleEditor } from './TitleEditor'
import './IdeaTitle.css'

type Props = {
  ideaId: string
  eventId: string
  title: string
  // Struck through: set aside by its recipient, or by a No.
  sunk: boolean
  // Renaming, started from the pencil or the idea's menu. The box takes the title's place.
  editing: boolean
  // Shows the pencil beside the title, for someone who can rename it.
  onEdit?: () => void
  pencilRef?: Ref<HTMLButtonElement>
  onDone: () => void
  onGone: () => void
}

// The idea's title, which turns into a text box where it stands while it is being renamed.
export function IdeaTitle({ ideaId, eventId, title, sunk, editing, onEdit, pencilRef, onDone, onGone }: Props) {
  const queryClient = useQueryClient()

  async function save(next: string) {
    await api(`/api/ideas/${ideaId}`, { method: 'PATCH', json: { title: next } })
    queryClient.setQueryData<IdeaPage>(ideaKey(ideaId), (page) => withChange(page, { title: next }))
    void refreshIdea(queryClient, ideaId, eventId)
  }

  if (editing) return <TitleEditor ideaId={ideaId} title={title} className="idea-title-edit" onSave={save} onDone={onDone} onGone={onGone} />
  return (
    <div className="idea-title-line">
      <h1 className={sunk ? 'idea-title idea-title-sunk' : 'idea-title'}>{title}</h1>
      {onEdit && (
        <button ref={pencilRef} type="button" className="idea-title-pencil" aria-label={`Rename ${title}`} onClick={onEdit}>
          <PencilIcon />
        </button>
      )}
    </div>
  )
}
