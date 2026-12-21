import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { TitleEditor, useKeptRename } from './TitleEditor'

// Whether a row's idea is being renamed. The row's menu is hidden meanwhile; once it ends, the
// keyboard goes back to the menu it was started from. A rename kept from before the page was lost
// starts it open.
export function useRenaming(ideaId: string) {
  const [renaming, setRenaming] = useState(useKeptRename(ideaId))
  const menuButton = useRef<HTMLButtonElement>(null)
  const was = useRef(false)
  useEffect(() => {
    if (was.current && !renaming) menuButton.current?.focus()
    was.current = renaming
  }, [renaming])
  return { renaming, start: () => setRenaming(true), done: () => setRenaming(false), menuButton }
}

type Props = {
  idea: { id: string; title: string }
  renaming: boolean
  onSave: (title: string) => Promise<void>
  onDone: () => void
  onGone: () => void
}

// The title in a list row: a link to the idea, or the box renaming it.
export function RowTitle({ idea, renaming, onSave, onDone, onGone }: Props) {
  if (renaming) return <TitleEditor ideaId={idea.id} title={idea.title} className="list-row-edit" onSave={onSave} onDone={onDone} onGone={onGone} />
  return (
    <Link to={`/ideas/${idea.id}`} className="list-row-title">
      {idea.title}
    </Link>
  )
}
