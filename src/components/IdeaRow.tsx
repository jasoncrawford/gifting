import type { ReactNode } from 'react'
import type { GroupIdea } from '../lib/events'
import { DecisionPill } from './DecisionPill'
import { IdeaMenu } from './IdeaMenu'
import { RowTitle, useRenaming } from './RowTitle'
import './IdeaRow.css'

type Props = {
  idea: GroupIdea
  recipientName: string
  // Who suggested it: "you", or a name.
  suggester: string
  // The grip, or null when the row can't be moved.
  handle: ReactNode
  readOnly: boolean
  onCycle: () => void
  onRename: (title: string) => Promise<void>
  onDeleted: () => void
  // Something it was about to do found it gone.
  onGone: () => void
}

const comments = (n: number) => (n === 1 ? '1 comment' : `${n} comments`)

export const rowClass = (sunk: boolean, handle: ReactNode) =>
  ['list-row', sunk && 'list-row-sunk', handle === null && 'list-row-plain'].filter(Boolean).join(' ')

// One idea for someone else: the title and a line about it on the left, the group's decision and
// the menu on the right.
export function IdeaRow({ idea, recipientName, suggester, handle, readOnly, onCycle, onRename, onDeleted, onGone }: Props) {
  const { renaming, start, done, menuButton } = useRenaming()
  const canRename = !readOnly && idea.canRename
  return (
    <div className={rowClass(idea.sunk, handle)} data-idea-id={idea.id}>
      {handle !== null && <div className="list-row-grip">{handle}</div>}
      <RowTitle idea={idea} renaming={renaming && canRename} onSave={onRename} onDone={done} onGone={onGone} />
      <div className="list-row-meta">
        {idea.isOwn ? <span className="tag tag-own">{recipientName}'s idea</span> : <span>Suggested by {suggester}</span>}
        {idea.commentCount > 0 && <span>{comments(idea.commentCount)}</span>}
        {idea.withdrawn && <span className="tag tag-mind">{recipientName} changed their mind</span>}
      </div>
      <div className="list-row-decision">
        <DecisionPill title={idea.title} decision={idea.decision} givers={idea.givers.map((g) => g.name)} onCycle={readOnly ? undefined : onCycle} />
      </div>
      <div className="list-row-menu">
        {!readOnly && !renaming && (
          <IdeaMenu
            title={idea.title}
            triggerRef={menuButton}
            items={canRename ? [{ label: 'Rename', onSelect: start }] : []}
            remove={idea.canDelete ? { variant: 'group', ideaId: idea.id, onDeleted } : undefined}
          />
        )}
      </div>
    </div>
  )
}
