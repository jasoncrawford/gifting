import { ApiError } from './api'

// What to tell the person when a call failed: the server's own words for the
// ones it wrote for people (a bad address, too many tries), else something plain.
export function messageFor(err: unknown): string {
  if (err instanceof ApiError && err.status >= 400 && err.status < 500) return err.message
  return "That didn't work. Try again in a moment."
}
