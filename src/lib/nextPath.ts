// A page to go to after signing in. Only a path inside this app counts; anything
// else (another site, a protocol-relative address, odd characters) becomes "/".
const CONTROL = /[\u0000-\u001f\u007f-\u009f\\]/

export function nextPath(raw: string | null | undefined): string {
  if (!raw || raw.length > 500 || CONTROL.test(raw) || !/^\/(?!\/)/.test(raw)) return '/'
  try {
    const url = new URL(raw, window.location.origin)
    return url.origin === window.location.origin ? url.pathname + url.search + url.hash : '/'
  } catch {
    return '/'
  }
}

export function signInPath(next: string): string {
  return `/sign-in?next=${encodeURIComponent(next)}`
}
