import { QueryCache, QueryClient, type QueryKey } from '@tanstack/react-query'
import { ApiError } from './api'

// Everything cached for an event, other than what `keep` says to leave alone: the event's own queries,
// its ideas' pages and their threads.
function forgetEvent(cache: QueryCache, eventId: string, keep: (key: QueryKey) => boolean): void {
  const ideas = new Set<string>()
  for (const q of cache.findAll({ queryKey: ['idea'] })) {
    const data = q.state.data as { context?: { eventId?: string } } | undefined
    if (q.queryKey.length === 2 && data?.context?.eventId === eventId) ideas.add(String(q.queryKey[1]))
  }
  for (const q of cache.getAll()) {
    const [kind, id] = q.queryKey
    if (keep(q.queryKey)) continue
    if ((kind === 'event' && id === eventId) || (kind === 'idea' && ideas.has(String(id)))) cache.remove(q)
  }
}

// A 404 for something already cached means the person can no longer see it: the event or idea is gone,
// or they were taken off it. Whatever was cached for it must not outlive the answer.
function onMissing(cache: QueryCache, failed: QueryKey): void {
  const [kind, id] = failed
  if (kind === 'event' && typeof id === 'string') {
    forgetEvent(cache, id, (key) => key[0] === 'event' && key[1] === id)
    for (const q of cache.findAll({ queryKey: ['event', id] })) q.setState({ data: undefined, dataUpdatedAt: 0 })
  } else if (kind === 'idea' && typeof id === 'string') {
    // The idea's own page stays, so a draft written on it can still be shown. The event it belongs to
    // is asked about again: if the person was taken off the event, that is where the cache is emptied.
    const eventId = (cache.find({ queryKey: ['idea', id] })?.state.data as { context?: { eventId?: string } } | undefined)?.context?.eventId
    if (eventId) void queryClient.invalidateQueries({ queryKey: ['event', eventId] })
  }
}

const queryCache: QueryCache = new QueryCache({
  onError: (error, query) => {
    if (error instanceof ApiError && error.status === 404) onMissing(queryCache, query.queryKey)
  },
})

// Query keys: ['account'], ['events'], ['event', eventId, ...], ['idea', ideaId, ...].
export const queryClient = new QueryClient({
  queryCache,
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      // A 4xx is an answer; only retry failures that might pass.
      retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
    },
  },
})
