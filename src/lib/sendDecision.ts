import { api } from './api'
import type { Decision, PersonRef } from './events'
import { choosing, sent } from './pendingDecisions'

// Decisions for one idea go to the server in the order they were chosen, whichever page chose them.
const chains = new Map<string, Promise<unknown>>()
const waiting = new Map<string, number>()

type Outcome = {
  // This choice couldn't be saved.
  failed: (err: unknown) => void
  // The last choice has been answered, whatever happened: time to take the truth from the server.
  settled: () => void
}

export function sendDecision(ideaId: string, decision: Decision, givers: PersonRef[], outcome: Outcome): void {
  waiting.set(ideaId, (waiting.get(ideaId) ?? 0) + 1)
  choosing(ideaId, { decision, givers })
  const giverIds = decision === 'yes' ? givers.map((g) => g.id) : []
  const send = () => api(`/api/ideas/${ideaId}/decision`, { method: 'PUT', json: { decision, giverIds } })
  const run = (chains.get(ideaId) ?? Promise.resolve()).catch(() => {}).then(send)
  chains.set(ideaId, run)
  run.catch(outcome.failed).finally(() => {
    const left = (waiting.get(ideaId) ?? 1) - 1
    waiting.set(ideaId, left)
    if (left === 0) {
      chains.delete(ideaId)
      waiting.delete(ideaId)
      sent(ideaId)
      outcome.settled()
    }
  })
}

// Leaving or reloading the page while a choice is waiting (or still on its way) would lose it without a
// word, so the browser asks first.
window.addEventListener('beforeunload', (e) => {
  if (waiting.size === 0) return
  e.preventDefault()
  e.returnValue = '' // Older browsers ask only when this is set.
})
