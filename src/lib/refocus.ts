import { useEffect, useRef } from 'react'

// How long after an action the page keeps trying to put focus back.
const WINDOW_MS = 800

// When a button's row moves or is rebuilt, the browser drops focus to the page. Call the returned
// function with a selector for the control that should have it, just before making the change; after
// each render in the next moment, focus goes back there if it isn't already.
export function useRefocus(): (selector: string) => void {
  const wanted = useRef<{ selector: string; until: number } | null>(null)
  useEffect(() => {
    const want = wanted.current
    if (!want) return
    if (Date.now() > want.until) {
      wanted.current = null
      return
    }
    // The first match that is on screen: a control can be drawn in two places, one for each width.
    const el = [...document.querySelectorAll<HTMLElement>(want.selector)].find((match) => match.checkVisibility())
    if (el && document.activeElement !== el) el.focus()
  })
  return (selector) => {
    wanted.current = { selector, until: Date.now() + WINDOW_MS }
  }
}
