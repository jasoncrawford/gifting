import type { ReactNode } from 'react'
import type { GroupIdea } from '../lib/events'
import { useSession } from '../lib/session'
import { useNames } from '../lib/names'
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

const comments = (n: number) => (n === 1 ? ' comment' : ' comments')

// A link reads as its site in a one-line preview: "https://www.tincan.kids/" is "tincan.kids".
const shortenLinks = (text: string) => text.replace(/https?:\/\/(?:www\.)?(\S+?)\/?(?=\s|$)/g, '$1')

// What the first comment said, for the line under the title.
function previewText(first: NonNullable<GroupIdea['firstComment']>): string {
  const body = shortenLinks(first.body.replace(/\s+/g, ' ').trim())
  if (body) return body
  return first.photos === 1 ? 'A photo' : `${first.photos} photos`
}

export const rowClass = (sunk: boolean, handle: ReactNode) =>
  ['list-row', sunk && 'list-row-sunk', handle === null && 'list-row-plain'].filter(Boolean).join(' ')

// One idea for someone else: the title, and under it where it came from and the first comment, on the left; the group's decision and
// the menu on the right. In a narrow list the decision moves to the start of the line under the title.
export function IdeaRow({ idea, recipientName, suggester, handle, readOnly, onCycle, onRename, onDeleted, onGone }: Props) {
  const { renaming, start, done, menuButton } = useRenaming(idea.id)
  const canRename = !readOnly && idea.canRename
  const { person } = useSession()
  const first = idea.firstComment
  const label = useNames()
  const firstBy = first && (first.author.id === person?.id ? 'You' : label(first.author))
  // Where the idea came from, or that its person took it back. Your own suggestions need no word.
  // Their own ideas are marked in yellow, as the page's explainer says.
  const about = idea.withdrawn
    ? `${recipientName} changed their mind`
    : idea.isOwn
      ? `${recipientName}'s idea`
      : suggester !== 'you'
        ? `from ${suggester}`
        : null
  const pill = <DecisionPill title={idea.title} decision={idea.decision} givers={idea.givers.map(label)} onCycle={readOnly ? undefined : onCycle} />
  return (
    <div className={rowClass(idea.sunk, handle)} data-idea-id={idea.id}>
      {handle !== null && <div className="list-row-grip">{handle}</div>}
      <RowTitle idea={idea} renaming={renaming && canRename} onSave={onRename} onDone={done} onGone={onGone} />
      {(about || first) && (
        <div className="list-row-preview">
          {/* On a phone the decision leads this line, so the title has the row; elsewhere it has a column of its own. */}
          <span className="list-row-decision-inline">{pill}</span>
          {about && <span className={idea.isOwn ? 'list-row-about tag tag-own' : 'list-row-about'}>{about}</span>}
          {about && first && (
            <span className="list-row-sep" aria-hidden="true">
              ·
            </span>
          )}
          {first && (
            <span className="list-row-comment">
              <span className="list-row-preview-text">
                <b>{firstBy}:</b> {previewText(first)}
              </span>
              {idea.commentCount > 1 && (
                <span className="list-row-count">
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
                    <path d="M2 3.5A1.5 1.5 0 0 1 3.5 2h9A1.5 1.5 0 0 1 14 3.5v6a1.5 1.5 0 0 1-1.5 1.5H6l-3.5 3V3.5z" />
                  </svg>
                  <span>
                    {idea.commentCount}
                    <span className="visually-hidden">{comments(idea.commentCount)}</span>
                  </span>
                </span>
              )}
            </span>
          )}
        </div>
      )}
      <div className="list-row-decision">
        {pill}
      </div>
      <div className="list-row-menu">
        {!readOnly && !(renaming && canRename) && (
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
