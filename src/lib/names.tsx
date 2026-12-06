import { useQuery } from '@tanstack/react-query'
import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react'
import { labelsFor, shortNameOf } from '../../shared/names'
import { eventQuery, type PersonRef } from './events'

type Labeled = Pick<PersonRef, 'id' | 'shortName'>
const Labels = createContext<Map<string, string> | null>(null)

// Everyone seen on one event, current or removed, so two who would go by the same name can be told
// apart on its pages. Until the event has loaded, everyone goes by their short name.
export function EventNames({ eventId, children }: { eventId: string; children: ReactNode }) {
  const { data } = useQuery(eventQuery(eventId))
  const labels = useMemo(
    () => (data ? labelsFor([...data.members.map((m) => m.person), ...data.removedMembers.map((r) => r.person)]) : null),
    [data],
  )
  return <Labels.Provider value={labels}>{children}</Labels.Provider>
}

// What to show in a "Goes by" box: blank unless they go by something other than the first word of their name.
export const goesByOf = (p: Pick<PersonRef, 'name' | 'shortName'>): string => (p.shortName === shortNameOf(p.name, null) ? '' : p.shortName)

// What to call a person here: their short name, or more of their name where the event needs it.
export function useNames(): (p: Labeled) => string {
  const labels = useContext(Labels)
  return useCallback((p: Labeled) => labels?.get(p.id) ?? p.shortName, [labels])
}
