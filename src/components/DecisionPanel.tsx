import { useId, useState } from 'react'
import type { Decision, GroupIdea, PersonRef } from '../lib/events'
import { useDecision } from '../lib/idea'
import { DecisionPill } from './DecisionPill'
import { FormError } from './FormError'
import './DecisionPanel.css'

const CHOICES: { decision: Decision; label: string }[] = [
  { decision: 'considering', label: 'Considering' },
  { decision: 'yes', label: 'Yes' },
  { decision: 'no', label: 'No' },
]

type Props = {
  idea: GroupIdea
  eventId: string
  // Current participants other than the recipient: the people who can be giving it.
  candidates: PersonRef[]
  // Nothing can change: the occasion has passed.
  readOnly: boolean
}

// The group's decision on an idea. Yes asks who is giving it; moving away from Yes clears them.
export function DecisionPanel({ idea, eventId, candidates, readOnly }: Props) {
  const heading = useId()
  const giversLabel = useId()
  const [problem, setProblem] = useState<string | null>(null)
  const { decide } = useDecision(idea.id, eventId, setProblem)
  const chosen = new Set(idea.givers.map((g) => g.id))
  const givers = candidates.filter((c) => chosen.has(c.id))

  return (
    <section className="decision" aria-labelledby={heading}>
      <h2 id={heading}>Decision</h2>
      {readOnly ? (
        <p className="decision-result">{idea.decision === 'yes' && idea.givers.length > 0 ? `Yes, from ${idea.givers.map((g) => g.name).join(', ')}` : CHOICES.find((c) => c.decision === idea.decision)!.label}</p>
      ) : (
        <>
          <DecisionPill title={idea.title} decision={idea.decision} givers={givers.map((g) => g.name)} />
          <div className="decision-choices">
            {CHOICES.map(({ decision, label }) => (
              <button
                key={decision}
                type="button"
                className="choice"
                aria-pressed={idea.decision === decision}
                onClick={() => idea.decision !== decision && decide(decision, [])}
              >
                {label}
              </button>
            ))}
          </div>
          <FormError>{problem}</FormError>
          {idea.decision === 'yes' && (
            <div className="decision-givers" role="group" aria-labelledby={giversLabel}>
              <div id={giversLabel} className="decision-givers-label">
                Who's giving it?
              </div>
              <div className="decision-chips">
                {candidates.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className="choice"
                    aria-pressed={chosen.has(c.id)}
                    onClick={() => decide('yes', chosen.has(c.id) ? givers.filter((g) => g.id !== c.id) : [...givers, c])}
                  >
                    {c.name}
                  </button>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  )
}
