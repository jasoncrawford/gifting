import { api } from './api'
import { withPendingChoices } from './pendingDecisions'

export type EventSummary = {
  id: string
  title: string
  kind: string
  image: string | null
  date: string
  occurrenceId: string
  // The viewer's own daily digest setting for this event.
  digestOn: boolean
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

// `name` is the full name; `shortName` what they go by, the first word of it unless they said otherwise.
export type PersonRef = { id: string; name: string; shortName: string; photoUrl: string | null }

export type Member = {
  person: PersonRef
  getsGifts: boolean
  participates: boolean
  isCreator: boolean
  canCorrectName: boolean
  canSetPhoto: boolean
  emailProblem: boolean
  canCorrectEmail: boolean
  emailKnown: boolean
}

export type EventDetail = {
  id: string
  title: string
  kind: string
  image: string | null
  occurrenceId: string | null
  date: string | null
  // The current occurrence has passed (every one has), so nothing on it can change.
  isPast: boolean
  pastOccurrences: { id: string; date: string; isPast: true }[]
  viewerIsCreator: boolean
  // The viewer's own daily digest setting for this event.
  viewerDigestOn: boolean
  members: Member[]
  // What they had when they left, so adding them back restores it.
  removedMembers: { person: PersonRef; getsGifts: boolean; participates: boolean }[]
}

export type Decision = 'considering' | 'yes' | 'no'

export type GroupIdea = {
  id: string
  title: string
  recipientId: string
  suggestedBy: string
  isOwn: boolean
  commentCount: number
  // The thread's first comment, for a preview under the title.
  firstComment: { author: PersonRef; body: string; photos: number } | null
  decision: Decision
  givers: PersonRef[]
  withdrawn: boolean
  sunk: boolean
  canDelete: boolean
  canRename: boolean
}

// What a recipient sees of their own idea: nothing about decisions, givers or comments.
export type OwnIdea = { id: string; title: string; withdrawn: boolean }

export type EventView = {
  wishList: OwnIdea[] | null
  recipients: { person: PersonRef; ideas: GroupIdea[] }[]
}

export const eventQuery = (eventId: string) => ({
  queryKey: ['event', eventId],
  queryFn: () => api<EventDetail>(`/api/events/${eventId}`),
})

export const eventViewKey = (eventId: string, occurrenceId: string) => ['event', eventId, 'view', occurrenceId]

export const eventViewQuery = (eventId: string, occurrenceId: string) => ({
  queryKey: eventViewKey(eventId, occurrenceId),
  // A decision still on its way shows over the server's older answer.
  queryFn: async () => withPendingChoices(await api<EventView>(`/api/occurrences/${occurrenceId}/view`)),
})
