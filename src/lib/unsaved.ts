import { useEffect } from 'react'
import { useBlocker } from 'react-router-dom'

// What the person entered that the server doesn't have yet. Two kinds:
// - a draft: something typed or chosen on the page and not yet sent (a comment, a title, a form);
// - a save: something sent and not yet answered (a post, an upload, a reorder), or waiting its turn.
// Reloading or leaving the page loses either without a word, so while there is one the browser asks
// first. Moving to another page inside the app loses only drafts (saves carry on), so that asks only
// for a draft (useAskBeforeDroppingDrafts).
// iOS Safari never asks before unloading, and the browser cancels requests still on their way when the
// page goes: a small one may already have reached the server, but an upload is cut off. So each form
// also keeps its draft on the device until its save is answered (drafts.ts), and it comes back when the
// page does; a decision waiting its turn is sent anyway as the page goes (sendDecision.ts).

const drafts = new Set<symbol>()
let saves = 0
// Set when the app itself leaves the page and nothing on it can be kept (the session has ended).
let leavingOnPurpose = false

function hasDraft(): boolean {
  return drafts.size > 0
}

function hasUnsaved(): boolean {
  return !leavingOnPurpose && (drafts.size > 0 || saves > 0)
}

// Counts a save from now until `release` is called. Release once only.
export function holdSave(): () => void {
  saves++
  let released = false
  return () => {
    if (released) return
    released = true
    saves--
  }
}

// Counts a save until the promise settles, and hands it back.
export function saving<T>(work: Promise<T>): Promise<T> {
  const release = holdSave()
  return work.finally(release)
}

// Marks the component as holding a draft while `has` is true.
export function useDraft(has: boolean): void {
  useEffect(() => {
    if (!has) return
    const token = Symbol('draft')
    drafts.add(token)
    return () => {
      drafts.delete(token)
    }
  }, [has])
}

// For a page change the app makes itself because nothing on the page can be kept: no asking.
export function leaveOnPurpose(): void {
  leavingOnPurpose = true
}

// Passed as navigation state by a page change that means to drop what was being written (the idea it
// was for was just deleted, say), so it doesn't ask.
export const DROP_DRAFTS = { dropDrafts: true }

// Before the app moves to another page while a draft is open, asks whether to leave it. Redirects
// (replacing the address) and changes within the same page don't ask. Used once, in the layout.
export function useAskBeforeDroppingDrafts(): void {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation, historyAction }) =>
      hasDraft() &&
      historyAction !== 'REPLACE' &&
      currentLocation.pathname !== nextLocation.pathname &&
      !(nextLocation.state as { dropDrafts?: boolean } | null)?.dropDrafts,
  )
  useEffect(() => {
    if (blocker.state !== 'blocked') return
    if (confirmDroppingDrafts()) blocker.proceed()
    else blocker.reset()
  }, [blocker])
}

// Whether to go ahead with something that drops any draft open now: yes if there is none, or if the
// person says so.
export function confirmDroppingDrafts(): boolean {
  return !hasDraft() || window.confirm("Leave this page? Something you entered here isn't saved yet.")
}

window.addEventListener('beforeunload', (e) => {
  if (!hasUnsaved()) return
  e.preventDefault()
  e.returnValue = '' // Older browsers ask only when this is set.
})
