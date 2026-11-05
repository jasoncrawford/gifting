import { env } from '../env.js'

// Our mail carries links and addresses that act for the person they were sent to: a sign-in link
// is reusable for 30 days. Posted to a thread, one would be linked and mailed to everyone on it, so
// nothing that holds one may be stored as comment text, whichever way it arrived.

const LINK_REMOVED = '[link removed]'

// One stretch of text a link could be part of. Mail apps write <url>, and quote marks end one too.
const RUN = /[^\s<>"'`]+/g
// Characters that can sit inside a link without showing.
const INVISIBLE = /[\u00ad\u200b-\u200d\u2060\ufeff]/g
const REPLY_ADDRESS = /reply\+[0-9a-f]{40}@/
const REPLY_TOKEN = /reply\+[0-9a-f]{40}/
// A sign-in token on its own: randomBytes(32) in base64url.
const BARE_TOKEN = /^[A-Za-z0-9_-]{43}[.,;:!?)]*$/
// SafeLinks can wrap a link that was already encoded, so more than one layer is undone.
const DECODE_ROUNDS = 3
// How far past our host name to look for the part that makes a link a token link.
const LOOK_AHEAD = 2048

const host = () => new URL(env.APP_URL).hostname.toLowerCase()

function percentDecoded(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/g, (encoded) => {
    try {
      return decodeURIComponent(encoded)
    } catch {
      return encoded
    }
  })
}

// Proofpoint's older format writes %3A as -3A and / as _.
const proofpointDecoded = (text: string): string =>
  text.includes('-3a') ? text.replace(/-([0-9a-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/_/g, '/') : text

// The run, lowercased, as itself and with each layer of wrapping taken off.
function forms(run: string): string[] {
  let form = run.replace(INVISIBLE, '').toLowerCase()
  const all = [form]
  for (let round = 0; round < DECODE_ROUNDS; round += 1) {
    const next = proofpointDecoded(percentDecoded(form)).replace(/&amp;/g, '&').replace(/=3d/g, '=')
    if (next === form) break
    all.push(next)
    form = next
  }
  return all
}

const opensAccount = (path: string): boolean =>
  path.startsWith('/l/') ||
  path.startsWith('/u/') ||
  (path.includes('unsubscribe') && /[?&;]t=/.test(path)) ||
  /[?&;](sensitive|confirmemail)=/.test(path)

function holdsTokenLink(form: string, name: string): boolean {
  for (let at = form.indexOf(name); at !== -1; at = form.indexOf(name, at + 1)) {
    if (at > 0 && /[a-z0-9.-]/.test(form[at - 1])) continue
    const path = form.slice(at + name.length, at + name.length + LOOK_AHEAD).replace(/^:\d{1,5}/, '')
    if (opensAccount(path)) return true
  }
  return false
}

const holdsToken = (run: string, name: string): boolean =>
  forms(run).some((form) => REPLY_ADDRESS.test(form) || holdsTokenLink(form, name))

// Replaces each token link and reply address, wrapped or not. Other links are left alone.
export function scrubTokenLinks(text: string): string {
  const name = host()
  return text.replace(RUN, (run) => (holdsToken(run, name) ? LINK_REMOVED : run))
}

// Whether something that could be part of a token is still there after the scrub, as when a link
// broke across two lines and only its first line was recognised.
export function hasTokenShape(text: string): boolean {
  const name = host()
  for (const [run] of text.matchAll(RUN)) {
    if (holdsToken(run, name) || forms(run).some((form) => REPLY_TOKEN.test(form))) return true
    // Random base64url always mixes cases and digits, which an ordinary long word doesn't.
    if (BARE_TOKEN.test(run) && /[a-z]/.test(run) && /[A-Z0-9_]/.test(run)) return true
  }
  return false
}
