import { useEffect, useRef } from 'react'
import { useLocation } from 'react-router-dom'

// Links in the daily digest end in a fragment that names a control: #reply on an idea, #add-<id> on
// an event. The browser scrolls to an id once, before this page has its data, so nothing would
// happen. Once `ready`, this finds the control for the fragment, scrolls it into view and puts the
// keyboard in it, once for each arrival. If the control isn't there (a past event has none), nothing happens.
export function useFocusFromHash(ready: boolean, find: (hash: string) => HTMLElement | null): void {
  const { hash, key } = useLocation()
  const done = useRef<string | null>(null)
  useEffect(() => {
    const arrival = `${key}${hash}`
    if (!ready || !hash || done.current === arrival) return
    const el = find(hash)
    if (!el) return
    done.current = arrival
    el.scrollIntoView({ block: 'center' })
    el.focus({ preventScroll: true })
  })
}
