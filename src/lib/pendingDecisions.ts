import type { Decision, EventView, GroupIdea, PersonRef } from './events'
import type { IdeaPage } from './idea'

// A decision as someone chose it: givers count only for a yes.
export type Choice = { decision: Decision; givers: PersonRef[] }

// The latest choice for each idea whose decisions haven't all been answered yet. Until they have, the
// server may still give an older answer (the next choice waits for the one before it), and a list fetched
// in that time would undo what the person sees. So whatever is fetched shows these choices over it.
const pending = new Map<string, Choice>()

export function choosing(ideaId: string, choice: Choice): void {
  pending.set(ideaId, choice)
}

// Every choice for the idea has been answered: the server's word is the truth again.
export function sent(ideaId: string): void {
  pending.delete(ideaId)
}

// The idea with a choice applied. A no, or an idea its person took back, sinks.
export function decided(idea: GroupIdea, { decision, givers }: Choice): GroupIdea {
  return { ...idea, decision, givers: decision === 'yes' ? givers : [], sunk: decision === 'no' || idea.withdrawn }
}

// Unsunk ideas first, each group in the order it had.
export const sink = (ideas: GroupIdea[]): GroupIdea[] => [...ideas.filter((i) => !i.sunk), ...ideas.filter((i) => i.sunk)]

export function withPendingChoices(view: EventView): EventView {
  if (pending.size === 0) return view
  return {
    ...view,
    recipients: view.recipients.map((r) =>
      r.ideas.some((i) => pending.has(i.id))
        ? { ...r, ideas: sink(r.ideas.map((i) => (pending.has(i.id) ? decided(i, pending.get(i.id)!) : i))) }
        : r,
    ),
  }
}

export function withPendingChoice(page: IdeaPage): IdeaPage {
  const choice = pending.get(page.idea.id)
  return choice && page.access === 'group' ? { ...page, idea: decided(page.idea, choice) } : page
}
