import { api, sendWhileLeaving } from './api'
import type { Decision, PersonRef } from './events'
import { choosing, sent } from './pendingDecisions'
import { holdSave } from './unsaved'

// Decisions for one idea go to the server in the order they were chosen, whichever page chose them.
const chains = new Map<string, Promise<unknown>>()
const waiting = new Map<string, number>()

// This page's name and its count of choices. The server ignores a choice from this page that arrives
// after a later one, so a choice can be sent again (see below) without an older one undoing it.
const page = crypto.randomUUID()
let count = 0
type Body = { decision: Decision; giverIds: string[]; page: string; seq: number }
// The last choice for each idea whose choices haven't all been answered.
const last = new Map<string, Body>()

type Outcome = {
  // This choice couldn't be saved.
  failed: (err: unknown) => void
  // The last choice has been answered, whatever happened: time to take the truth from the server.
  settled: () => void
}

export function sendDecision(ideaId: string, decision: Decision, givers: PersonRef[], outcome: Outcome): void {
  // Waiting its turn, or on its way: leaving the page would lose it.
  const release = holdSave()
  waiting.set(ideaId, (waiting.get(ideaId) ?? 0) + 1)
  choosing(ideaId, { decision, givers })
  const body: Body = { decision, giverIds: decision === 'yes' ? givers.map((g) => g.id) : [], page, seq: ++count }
  last.set(ideaId, body)
  // keepalive: WebKit (and so Safari) cancels a request in flight as the page unloads, which would let the
  // next choice go out at once and fail, leaving nothing for pagehide to send. One that outlives the page
  // isn't cancelled, so the next choice still waits and goes out from pagehide.
  const send = () => api(`/api/ideas/${ideaId}/decision`, { method: 'PUT', json: body, keepalive: true })
  const run = (chains.get(ideaId) ?? Promise.resolve()).catch(() => {}).then(send)
  chains.set(ideaId, run)
  run.catch(outcome.failed).finally(() => {
    release()
    const left = (waiting.get(ideaId) ?? 1) - 1
    waiting.set(ideaId, left)
    if (left === 0) {
      chains.delete(ideaId)
      waiting.delete(ideaId)
      last.delete(ideaId)
      sent(ideaId)
      outcome.settled()
    }
  })
}

// Leaving or reloading the page while a choice is waiting (or still on its way) would lose it without a
// word, so the browser asks first (src/lib/unsaved.ts). Not every browser does (iOS Safari never asks),
// so a page that goes away anyway sends the last choice for each idea with a request that outlives it.
// So does a page that is merely hidden: on a phone, a page in the background may be closed without
// another word.
function sendLastChoices(): void {
  for (const [ideaId, body] of last) sendWhileLeaving(`/api/ideas/${ideaId}/decision`, { method: 'PUT', json: body })
}
window.addEventListener('pagehide', sendLastChoices)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') sendLastChoices()
})
