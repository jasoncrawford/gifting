import { sql, type Db } from '../db.js'
import { verifyUnsubscribeToken } from '../email/unsubscribe.js'
import { env } from '../env.js'
import { hash } from '../models/login-token.js'

// Our mail carries links and addresses that act for the person they were sent to: a sign-in link
// is reusable for 30 days. Posted to a thread, one would be linked and mailed to everyone on it, so
// nothing that holds one may be stored as comment text, whichever way it arrived. scrubTokenLinks
// recognises the links by what they look like; findLiveTokens checks text against the real tokens,
// so it also catches one a mail app broke across lines, and never mistakes a long word for one.

const LINK_REMOVED = '[link removed]'

// One stretch of text a link could be part of. Mail apps write <url>, and quote marks end one too.
const RUN = /[^\s<>"'`]+/g
const RUN_END = /[\s<>"'`]/
// Characters that can sit inside a link without showing.
const INVISIBLE = /[\u00ad\u200b-\u200d\u2060\ufeff]/g
const INVISIBLE_CHAR = /[\u00ad\u200b-\u200d\u2060\ufeff]/
const REPLY_ADDRESS = /reply\+[0-9a-f]{40}@/
// SafeLinks can wrap a link that was already encoded, so more than one layer is undone.
const DECODE_ROUNDS = 3
// How far past our host name to look for the part that makes a link a token link.
const LOOK_AHEAD = 2048
// A login token is randomBytes(32) in base64url, a reply token 20 bytes in hex.
const LOGIN_TOKEN_LENGTH = 43
const REPLY_TOKEN_LENGTH = 40
const LOGIN_RUN = new RegExp(`[A-Za-z0-9_-]{${LOGIN_TOKEN_LENGTH},}`, 'g')
const REPLY_RUN = new RegExp(`[0-9a-fA-F]{${REPLY_TOKEN_LENGTH},}`, 'g')
// An unsubscribe token's payload is base64url JSON that always opens with {"p":", which is how one
// is found when a line break has joined it to the word before. Its signature is 43 characters.
const UNSUBSCRIBE = /eyJwIjoi[A-Za-z0-9_-]{0,400}\.[A-Za-z0-9_-]{43}/g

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

// Where a found token sits in the text it was found in.
type Span = { start: number; end: number }

// Every real token in the text, as spans of that text. A span may cover a line break, because the
// search runs with whitespace taken out, and a run longer than a token is tried at every position,
// because the same removal can join a token to the next word. Login tokens are found by hash and
// reply tokens by value, in one query, whatever their purpose and whether or not they are still
// good. Call it with text already held to the comment limit: its cost grows with the length.
export async function findLiveTokens(text: string, db: Db = sql): Promise<Span[]> {
  let joined = ''
  const at: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    if (/\s/.test(text[i]) || INVISIBLE_CHAR.test(text[i])) continue
    joined += text[i]
    at.push(i)
  }
  const span = (start: number, length: number): Span => ({ start: at[start], end: at[start + length - 1] + 1 })

  const spans: Span[] = []
  const candidates = new Map<string, Span[]>()
  const collect = (run: RegExp, length: number, keyOf: (value: string) => string) => {
    for (const m of joined.matchAll(run)) {
      for (let i = 0; i + length <= m[0].length; i += 1) {
        const key = keyOf(m[0].slice(i, i + length))
        const known = candidates.get(key)
        if (known) known.push(span(m.index + i, length))
        else candidates.set(key, [span(m.index + i, length)])
      }
    }
  }
  collect(LOGIN_RUN, LOGIN_TOKEN_LENGTH, hash)
  const hashes = [...candidates.keys()]
  collect(REPLY_RUN, REPLY_TOKEN_LENGTH, (value) => value.toLowerCase())
  const replies = [...candidates.keys()].slice(hashes.length)

  for (const m of joined.matchAll(UNSUBSCRIBE)) {
    if (verifyUnsubscribeToken(m[0])) spans.push(span(m.index, m[0].length))
  }
  if (candidates.size > 0) {
    const rows = await db<{ found: string }[]>`
      select token_hash as found from login_tokens where token_hash = any(${hashes}::text[])
      union all
      select token as found from reply_tokens where token = any(${replies}::text[])`
    for (const { found } of rows) spans.push(...(candidates.get(found) ?? []))
  }
  return spans
}

// Text safe to store as a comment: each real token replaced, wherever it stands and however it is
// wrapped, along with the rest of the link around it, and then any token link by its look. In this
// order, because the scrub could otherwise take half of a broken token and leave the other half.
export async function withoutTokens(text: string, db: Db = sql): Promise<string> {
  const spans = (await findLiveTokens(text, db)).sort((a, b) => a.start - b.start)
  const isRun = (ch: string | undefined) => ch !== undefined && !RUN_END.test(ch)
  let out = ''
  let from = 0
  for (const span of spans) {
    let { start, end } = span
    while (start > from && isRun(text[start - 1])) start -= 1
    while (isRun(text[end])) end += 1
    if (span.start >= from) out += `${text.slice(from, start)}${LINK_REMOVED}`
    from = Math.max(from, end)
  }
  return scrubTokenLinks(out + text.slice(from))
}

// For a reply that posts whole or not at all, read before the scrub: whether the scrub would leave
// any of a real token behind. One broken across lines counts even when the scrub would take its
// first half, since the second half would stay.
export async function scrubLeavesToken(text: string, db: Db = sql): Promise<boolean> {
  const spans = await findLiveTokens(text, db)
  if (spans.length === 0) return false
  if (spans.some(({ start, end }) => /\s/.test(text.slice(start, end)))) return true
  return (await findLiveTokens(scrubTokenLinks(text), db)).length > 0
}
