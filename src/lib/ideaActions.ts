import { useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { api } from './api'
import { eventViewKey, type Decision, type EventView, type GroupIdea } from './events'

export type MoveTo = { afterId?: string; beforeId?: string }
export type Actions = {
  add: (recipientId: string, title: string) => Promise<void>
  decide: (idea: GroupIdea, next: Decision) => void
  move: (list: 'wish' | { recipientId: string }, id: string, to: MoveTo, order: string[]) => void
  setWithdrawn: (id: string, withdrawn: boolean) => void
  // Takes the page's mind off a stale list after something else changed it.
  refresh: () => Promise<void>
}

export const NEXT: Record<Decision, Decision> = { considering: 'yes', yes: 'no', no: 'considering' }

// Unsunk ideas first, each group in the order it had.
const sink = (ideas: GroupIdea[]) => [...ideas.filter((i) => !i.sunk), ...ideas.filter((i) => i.sunk)]

// Decisions for one idea go to the server in the order they were tapped.
const chains = new Map<string, Promise<unknown>>()
const waiting = new Map<string, number>()

// The things a person does to ideas on the event page. Each changes the list at once and puts it
// right again from the server if the request fails, saying so through `fail`.
export function useIdeaActions(eventId: string, occurrenceId: string, fail: (message: string | null) => void, added: () => void): Actions {
  const queryClient = useQueryClient()
  return useMemo(() => {
    const key = eventViewKey(eventId, occurrenceId)
    const refresh = () => queryClient.invalidateQueries({ queryKey: ['event', eventId] })
    const edit = (change: (view: EventView) => EventView) => queryClient.setQueryData<EventView>(key, (view) => (view ? change(view) : view))

    return {
      refresh,

      async add(recipientId, title) {
        await api(`/api/occurrences/${occurrenceId}/ideas`, { method: 'POST', json: { recipientId, title } })
        fail(null)
        added()
        // Refetch before answering, so the row is there when the input clears.
        await refresh()
      },

      decide(idea, next) {
        fail(null)
        // A refetch still on its way would land over the change below.
        void queryClient.cancelQueries({ queryKey: key })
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
        waiting.set(idea.id, (waiting.get(idea.id) ?? 0) + 1)
        const send = () => api(`/api/ideas/${idea.id}/decision`, { method: 'PUT', json: { decision: next, giverIds: [] } })
        const run = (chains.get(idea.id) ?? Promise.resolve()).catch(() => {}).then(send)
        chains.set(idea.id, run)
        run
          .catch(() => fail("We couldn't save that decision. It's back as it was."))
          .finally(() => {
            const left = (waiting.get(idea.id) ?? 1) - 1
            waiting.set(idea.id, left)
            // Once the last tap has been answered, take the order and givers from the server.
            if (left === 0) {
              chains.delete(idea.id)
              waiting.delete(idea.id)
              void refresh()
            }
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
  }, [queryClient, eventId, occurrenceId, fail, added])
}
