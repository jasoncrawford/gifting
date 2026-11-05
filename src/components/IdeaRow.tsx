import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import type { GroupIdea } from '../lib/events'
import { DecisionPill } from './DecisionPill'
import { DeleteMenu } from './DeleteMenu'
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
  onDeleted: () => void
}

const comments = (n: number) => (n === 0 ? 'No comments yet' : n === 1 ? '1 comment' : `${n} comments`)

// One idea for someone else: title, who suggested it, comments and the group's decision.
export function IdeaRow({ idea, recipientName, suggester, handle, readOnly, onCycle, onDeleted }: Props) {
  return (
    <div className={idea.sunk ? 'idea-row idea-row-sunk' : 'idea-row'} data-idea-id={idea.id}>
      <div className="idea-row-top">
        {handle}
        <Link to={`/ideas/${idea.id}`} className="idea-row-title">
          {idea.title}
        </Link>
        {!readOnly && idea.canDelete && <DeleteMenu title={idea.title} variant="group" ideaId={idea.id} onDeleted={onDeleted} />}
      </div>
      <div className="idea-row-meta">
        {idea.isOwn ? <span className="tag tag-own">{recipientName}'s idea</span> : <span>Suggested by {suggester}</span>}
        <span>{comments(idea.commentCount)}</span>
        {idea.withdrawn && <span className="tag tag-mind">{recipientName} changed their mind</span>}
      </div>
      <div className="idea-row-decision">
        <DecisionPill title={idea.title} decision={idea.decision} givers={idea.givers.map((g) => g.name)} onCycle={readOnly ? undefined : onCycle} />
      </div>
    </div>
  )
}
