import { api } from './api'

export type EventSummary = {
  id: string
  title: string
  kind: string
  image: string | null
  date: string
  occurrenceId: string
}
export type Suggestion = { kind: string; title: string; date: string }
export type Contact = { personId: string; name: string; emailKnown: boolean }

export const eventsQuery = (scope: 'upcoming' | 'past') => ({
  queryKey: ['events', scope],
  queryFn: () => api<{ events: EventSummary[] }>(`/api/events?scope=${scope}`),
})

export const suggestionsQuery = {
  queryKey: ['suggestions'],
  queryFn: () => api<{ suggestions: Suggestion[] }>('/api/suggestions'),
}

export const contactsQuery = {
  queryKey: ['contacts'],
  queryFn: () => api<{ contacts: Contact[] }>('/api/contacts'),
}
