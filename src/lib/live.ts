import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { useDragging } from './dragging'
import { supabase } from './supabase'

// What a signal says: that something changed, never what. The page asks the API for the rest.
type Signal = { eventId: string; ideaId?: string }

const isSignal = (value: unknown): value is Signal => {
  const v = value as Signal | null
  return !!v && typeof v.eventId === 'string' && (v.ideaId === undefined || typeof v.ideaId === 'string')
}

function applySignal(queryClient: QueryClient, { eventId, ideaId }: Signal): void {
  if (ideaId) void queryClient.invalidateQueries({ queryKey: ['idea', ideaId] })
  void queryClient.invalidateQueries({ queryKey: ['event', eventId] })
  void queryClient.invalidateQueries({ queryKey: ['events'] })
}

// After a gap in the connection, anything may have changed.
function catchUp(queryClient: QueryClient): void {
  for (const key of ['event', 'idea', 'events']) void queryClient.invalidateQueries({ queryKey: [key] })
}

const keyOf = ({ eventId, ideaId }: Signal) => `${eventId}|${ideaId ?? ''}`
const BATCH_MS = 200

const backoff = (attempt: number) => Math.min(1000 * 2 ** attempt, 30_000)

type Handlers = { onSignal: (signal: Signal) => void; onCatchUp: () => void }

// One private channel for one person. If it fails it is replaced, with growing pauses, and once it is
// back `onCatchUp` is called. Returns the function that ends it for good.
function openChannel(userId: string, { onSignal, onCatchUp }: Handlers): () => void {
  let stopped = false
  let channel: ReturnType<typeof supabase.channel> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let gap = false

  const join = () => {
    const mine = supabase.channel(`user:${userId}`, { config: { private: true } })
    channel = mine
    mine
      .on('broadcast', { event: 'changed' }, (message) => {
        if (isSignal(message.payload)) onSignal(message.payload)
      })
      .subscribe((status) => {
        if (stopped || channel !== mine) return
        if (status === 'SUBSCRIBED') {
          clearTimeout(timer)
          attempt = 0
          if (gap) {
            gap = false
            onCatchUp()
          }
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          gap = true
          clearTimeout(timer)
          timer = setTimeout(() => void replace(mine), backoff(attempt++))
        }
      })
  }

  const replace = async (old: NonNullable<typeof channel>) => {
    if (stopped || channel !== old) return
    channel = undefined
    await supabase.removeChannel(old)
    if (!stopped) join()
  }

  join()
  return () => {
    stopped = true
    clearTimeout(timer)
    if (channel) void supabase.removeChannel(channel)
    channel = undefined
  }
}

// Keeps the open pages current. Mounted once in the shell. Whoever is signed in gets their own
// channel; a different person, or none, never inherits the previous one. A signal that comes while
// something is being dragged waits for the drop.
export function useLiveUpdates(): void {
  const queryClient = useQueryClient()
  const { isDragging } = useDragging()
  const dragging = useRef(isDragging)
  const waiting = useRef(new Map<string, Signal>())
  dragging.current = isDragging

  useEffect(() => {
    if (isDragging) return
    for (const signal of waiting.current.values()) applySignal(queryClient, signal)
    waiting.current.clear()
  }, [isDragging, queryClient])

  useEffect(() => {
    let userId: string | null = null
    let stop: (() => void) | undefined
    let generation = 0
    const batch = new Map<string, Signal>()
    let timer: ReturnType<typeof setTimeout> | undefined
    // A burst of signals is one round of questions, asked once it has settled for a moment.
    const flush = () => {
      timer = undefined
      const signals = [...batch.values()]
      batch.clear()
      for (const signal of signals) {
        if (dragging.current) waiting.current.set(keyOf(signal), signal)
        else applySignal(queryClient, signal)
      }
    }
    const onSignal = (signal: Signal) => {
      if (dragging.current) waiting.current.set(keyOf(signal), signal)
      else {
        batch.set(keyOf(signal), signal)
        timer ??= setTimeout(flush, BATCH_MS)
      }
    }
    const drop = () => {
      clearTimeout(timer)
      timer = undefined
      batch.clear()
    }

    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      const next = session?.user.id ?? null
      // The channel is authorized with the token set before it joins; a refreshed token is set for the open one.
      const authorized = session ? supabase.realtime.setAuth(session.access_token) : undefined
      if (next === userId) return
      // Whoever was joining or joined is over, including one still waiting on its authorization.
      const mine = ++generation
      stop?.()
      stop = undefined
      userId = next
      waiting.current.clear()
      drop()
      if (!next) return
      void (async () => {
        await authorized
        if (mine === generation) stop = openChannel(next, { onSignal, onCatchUp: () => catchUp(queryClient) })
      })()
    })
    return () => {
      generation++
      drop()
      data.subscription.unsubscribe()
      stop?.()
    }
  }, [queryClient])
}
