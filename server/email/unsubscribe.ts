import { createHmac, timingSafeEqual } from 'node:crypto'
import { env } from '../env.js'
import { isUuid } from '../http.js'

// What an unsubscribe link switches off: email about one idea, one event's digest, or everything.
export type UnsubscribeScope = { kind: 'idea'; ideaId: string } | { kind: 'digest'; eventId: string } | { kind: 'all' }
export type UnsubscribeClaim = { personId: string; scope: UnsubscribeScope }

const BASE64URL = /^[A-Za-z0-9_-]+$/

// The prefix keeps these signatures from being valid for anything else signed with the same secret.
const sign = (payload: string) => createHmac('sha256', env.LINK_SECRET).update(`unsub:${payload}`).digest()

function tokenFor(personId: string, scope: UnsubscribeScope): string {
  const compact =
    scope.kind === 'idea' ? { p: personId, k: 'i', i: scope.ideaId } : scope.kind === 'digest' ? { p: personId, k: 'd', e: scope.eventId } : { p: personId, k: 'a' }
  const payload = Buffer.from(JSON.stringify(compact)).toString('base64url')
  return `${payload}.${sign(payload).toString('base64url')}`
}

// Signed, never expires and signs nobody in: the token only names what to switch off for whom.
export const unsubscribeUrl = (personId: string, scope: UnsubscribeScope) => `${env.APP_URL}/unsubscribe?t=${tokenFor(personId, scope)}`

// The same token for the List-Unsubscribe header, which mail apps POST to without opening a page.
export const oneClickUrl = (personId: string, scope: UnsubscribeScope) => `${env.APP_URL}/api/unsubscribe?t=${tokenFor(personId, scope)}`

// The claim a genuine token carries, or null for anything altered or malformed.
export function verifyUnsubscribeToken(token: string | undefined): UnsubscribeClaim | null {
  const parts = (token ?? '').split('.')
  if (parts.length !== 2 || !parts.every((p) => BASE64URL.test(p))) return null
  const [payload, signature] = parts
  const given = Buffer.from(signature, 'base64url')
  const expected = sign(payload)
  // Only the canonical spelling counts, so a signature can't be written two ways.
  if (given.length !== expected.length || given.toString('base64url') !== signature || !timingSafeEqual(given, expected)) return null
  let data: Record<string, unknown>
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString())
  } catch {
    return null
  }
  if (!isUuid(data.p)) return null
  if (data.k === 'a') return { personId: data.p, scope: { kind: 'all' } }
  if (data.k === 'i' && isUuid(data.i)) return { personId: data.p, scope: { kind: 'idea', ideaId: data.i } }
  if (data.k === 'd' && isUuid(data.e)) return { personId: data.p, scope: { kind: 'digest', eventId: data.e } }
  return null
}
