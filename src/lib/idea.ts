import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { api, ApiError } from './api'
import type { Decision, GroupIdea, OwnIdea, PersonRef } from './events'

// What the page around an idea needs. None of it is hidden from the recipient of an own idea.
export type IdeaContext = {
  eventId: string
  eventTitle: string
  occurrenceId: string
  recipient: PersonRef
  suggestedBy: PersonRef
}

export type IdeaPage = { access: 'group'; idea: GroupIdea; context: IdeaContext } | { access: 'own'; idea: OwnIdea; context: IdeaContext }

export type CommentView = {
  id: string
  author: PersonRef
  body: string
  source: 'web' | 'email'
  createdAt: string
  editedAt: string | null
  images: { url: string; contentType: string }[]
  tags: PersonRef[]
  mine: boolean
}

export type Thread = { notes: CommentView[]; comments: CommentView[] }
export type Taggable = PersonRef & { blocked: boolean }

export const ideaKey = (ideaId: string) => ['idea', ideaId]

export const ideaQuery = (ideaId: string) => ({
  queryKey: ideaKey(ideaId),
  queryFn: () => api<IdeaPage>(`/api/ideas/${ideaId}`),
})

export const threadQuery = (ideaId: string) => ({
  queryKey: [...ideaKey(ideaId), 'comments'],
  queryFn: () => api<Thread>(`/api/ideas/${ideaId}/comments`),
})

export const subscriptionQuery = (ideaId: string) => ({
  queryKey: [...ideaKey(ideaId), 'subscription'],
  queryFn: () => api<{ on: boolean }>(`/api/ideas/${ideaId}/subscription`),
})

export const taggableQuery = (ideaId: string) => ({
  queryKey: [...ideaKey(ideaId), 'taggable'],
  queryFn: () => api<{ people: Taggable[] }>(`/api/ideas/${ideaId}/taggable`),
})

// The page with a title or a changed mind applied, for showing a change before the server confirms it.
export function withChange(page: IdeaPage | undefined, change: { title?: string; withdrawn?: boolean }): IdeaPage | undefined {
  if (!page) return page
  return page.access === 'group' ? { ...page, idea: { ...page.idea, ...change } } : { ...page, idea: { ...page.idea, ...change } }
}

export const isNotFound = (error: unknown) => error instanceof ApiError && error.status === 404

// Everything on the idea page and the event page that an idea's change can touch.
export function refreshIdea(queryClient: QueryClient, ideaId: string, eventId: string): Promise<unknown> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ideaKey(ideaId) }),
    queryClient.invalidateQueries({ queryKey: ['event', eventId] }),
  ])
}

// Decisions for one idea go to the server in the order they were chosen.
const chains = new Map<string, Promise<unknown>>()
const waiting = new Map<string, number>()

export type DecisionActions = {
  // Shows the choice at once and saves it. `fail` is told if it couldn't be saved.
  decide: (next: Decision, givers: PersonRef[]) => void
}

export function useDecision(ideaId: string, eventId: string, fail: (message: string | null) => void): DecisionActions {
  const queryClient = useQueryClient()
  return useMemo(
    () => ({
      decide(next, givers) {
        fail(null)
        const key = ideaKey(ideaId)
        // A refetch still on its way would land over the change below.
        void queryClient.cancelQueries({ queryKey: key })
        queryClient.setQueryData<IdeaPage>(key, (page) =>
          page?.access === 'group' ? { ...page, idea: { ...page.idea, decision: next, givers: next === 'yes' ? givers : [] } } : page,
        )
        waiting.set(ideaId, (waiting.get(ideaId) ?? 0) + 1)
        const send = () =>
          api(`/api/ideas/${ideaId}/decision`, {
            method: 'PUT',
            json: { decision: next, giverIds: next === 'yes' ? givers.map((g) => g.id) : [] },
          })
        const run = (chains.get(ideaId) ?? Promise.resolve()).catch(() => {}).then(send)
        chains.set(ideaId, run)
        run
          .catch((err) => fail(isNotFound(err) ? null : "We couldn't save that decision. It's back as it was."))
          .finally(() => {
            const left = (waiting.get(ideaId) ?? 1) - 1
            waiting.set(ideaId, left)
            // Once the last choice has been answered, take the truth from the server, whatever happened.
            if (left === 0) {
              chains.delete(ideaId)
              waiting.delete(ideaId)
              void refreshIdea(queryClient, ideaId, eventId)
            }
          })
      },
    }),
    [queryClient, ideaId, eventId, fail],
  )
}
