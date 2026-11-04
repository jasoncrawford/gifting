import { QueryClient } from '@tanstack/react-query'
import { ApiError } from './api'

// Query keys: ['account'], ['events'], ['event', eventId, ...], ['idea', ideaId, ...].
export const queryClient = new QueryClient({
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
