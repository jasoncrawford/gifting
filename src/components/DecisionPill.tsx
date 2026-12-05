import type { Decision } from '../lib/events'
import { NEXT } from '../lib/ideaActions'
import './DecisionPill.css'

const WORD: Record<Decision, string> = { considering: 'Considering', yes: 'Yes', no: 'No' }

// "Sam and Ben", "Sam, Ben and Lena".
export const names = (list: string[]): string => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`)

type Props = {
  title: string
  decision: Decision
  // Who said they would give it. Shown after a yes.
  givers: string[]
  // Left out for a past occurrence, where nothing can change.
  onCycle?: () => void
}

// The group's decision on an idea. Tapping it moves on to the next: considering, yes, no.
export function DecisionPill({ title, decision, givers, onCycle }: Props) {
  const text = decision === 'yes' && givers.length > 0 ? `Yes, from ${names(givers)}` : WORD[decision]
  const face = (
    <span className={`pill pill-${decision}`}>
      {decision === 'yes' && (
        <svg aria-hidden="true" width="20" height="12" viewBox="0 0 120 70">
          <path d="M60 42C40 4 4 4 10 30c3 18 30 18 50 12z" fill="var(--butter)" />
          <path d="M60 42c20-38 56-38 50-12-3 18-30 18-50 12z" fill="var(--butter)" />
          <rect x="49" y="30" width="22" height="22" rx="7" fill="var(--pink)" />
        </svg>
      )}
      {decision === 'yes' && givers.length > 0 ? (
        <span>
          Yes<span className="pill-givers">, from {names(givers)}</span>
        </span>
      ) : (
        text
      )}
    </span>
  )
  if (!onCycle) return face
  // The button is the full 44px a finger needs; the pill drawn inside it is smaller.
  return (
    <button
      type="button"
      className="pill-button"
      aria-label={`Decision for ${title}: ${text}. Tap to change to ${WORD[NEXT[decision]]}.`}
      data-focus-target
      onClick={onCycle}
    >
      {face}
    </button>
  )
}
