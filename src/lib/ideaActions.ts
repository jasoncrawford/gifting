import { useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { api } from './api'
import { sendDecision } from './sendDecision'
import { eventViewKey, type Decision, type EventView, type GroupIdea } from './events'
import { ideaKey } from './idea'

export type MoveTo = { afterId?: string; beforeId?: string }
export type Actions = {
  add: (recipientId: string, title: string) => Promise<void>
  decide: (idea: GroupIdea, next: Decision) => void
  move: (list: 'wish' | { recipientId: string }, id: string, to: MoveTo, order: string[]) => void
  setWithdrawn: (id: string, withdrawn: boolean) => void
  // Saves first, so the box can say what was wrong; rejects with the server's error.
  rename: (id: string, title: string) => Promise<void>
  // Takes the page's mind off a stale list after something else changed it.
  refresh: () => Promise<void>
}

export const NEXT: Record<Decision, Decision> = { considering: 'yes', yes: 'no', no: 'considering' }

// Unsunk ideas first, each group in the order it had.
const sink = (ideas: GroupIdea[]) => [...ideas.filter((i) => !i.sunk), ...ideas.filter((i) => i.sunk)]

// The things a person does to ideas on the event page. Each changes the list at once and puts it
// right again from the server if the request fails, saying so through `fail`.
export function useIdeaActions(eventId: string, occurrenceId: string, fail: (message: string | null) => void): Actions {
  const queryClient = useQueryClient()
  return useMemo(() => {
    const key = eventViewKey(eventId, occurrenceId)
    const refresh = () => queryClient.invalidateQueries({ queryKey: ['event', eventId] })
    // A refetch still on its way would land over the change, so it goes first.
    const edit = (change: (view: EventView) => EventView) => {
      void queryClient.cancelQueries({ queryKey: key })
      queryClient.setQueryData<EventView>(key, (view) => (view ? change(view) : view))
    }

    return {
      refresh,

      async add(recipientId, title) {
        await api(`/api/occurrences/${occurrenceId}/ideas`, { method: 'POST', json: { recipientId, title } })
        fail(null)
        // Refetch before answering, so the row is there when the input clears.
        await refresh()
      },

      decide(idea, next) {
        fail(null)
        edit((view) => ({
          ...view,
          recipients: view.recipients.map((r) =>
            r.person.id !== idea.recipientId
              ? r
              : {
                  ...r,
                  ideas: sink(
                    r.ideas.map((i) => (i.id === idea.id ? { ...i, decision: next, givers: [], sunk: next === 'no' || i.withdrawn } : i)),
                  ),
                },
          ),
        }))
        // Once the last tap has been answered, take the order and givers from the server.
        sendDecision(idea.id, next, [], {
          failed: () => fail("We couldn't save that decision. It's back as it was."),
          settled: () => void refresh(),
        })
      },

      move(list, id, to, order) {
        fail(null)
        const rank = (ids: string[]) => <T extends { id: string }>(items: T[]) => {
          const first = ids.map((x) => items.find((i) => i.id === x)).filter((i): i is T => !!i)
          return [...first, ...items.filter((i) => !ids.includes(i.id))]
        }
        const arrange = rank(order)
        edit((view) =>
          list === 'wish'
            ? { ...view, wishList: view.wishList && arrange(view.wishList) }
            : {
                ...view,
                recipients: view.recipients.map((r) => (r.person.id === list.recipientId ? { ...r, ideas: arrange(r.ideas) } : r)),
              },
        )
        api(`/api/ideas/${id}/move`, { method: 'POST', json: to })
          .catch(() => fail("We couldn't save the new order. It's back as it was."))
          .finally(() => void refresh())
      },

      async rename(id, title) {
        await api(`/api/ideas/${id}`, { method: 'PATCH', json: { title } })
        fail(null)
        const retitle = <T extends { id: string; title: string }>(items: T[]) => items.map((i) => (i.id === id ? { ...i, title } : i))
        edit((view) => ({
          ...view,
          wishList: view.wishList && retitle(view.wishList),
          recipients: view.recipients.map((r) => ({ ...r, ideas: retitle(r.ideas) })),
        }))
        void queryClient.invalidateQueries({ queryKey: ideaKey(id) })
        void refresh()
      },

      setWithdrawn(id, withdrawn) {
        fail(null)
        edit((view) => ({
          ...view,
          wishList:
            view.wishList &&
            [...view.wishList.map((i) => (i.id === id ? { ...i, withdrawn } : i))].sort((a, b) => Number(a.withdrawn) - Number(b.withdrawn)),
        }))
        api(`/api/ideas/${id}/${withdrawn ? 'withdraw' : 'restore'}`, { method: 'POST' })
          .catch(() => fail("We couldn't save that. It's back as it was."))
          .finally(() => void refresh())
      },
    }
  }, [queryClient, eventId, occurrenceId, fail])
}
