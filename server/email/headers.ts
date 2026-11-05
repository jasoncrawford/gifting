import { randomUUID } from 'node:crypto'
import { env } from '../env.js'

// Every header value, subject and display name passes through here. Line breaks are what let
// text typed by a user start a new header, so they and every other control character go, along
// with the invisible characters that can disguise a name. U+200C and U+200D stay: emoji sequences
// and several scripts need them.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g
// In a display name the invisible characters are taken out, not turned into a space.
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g

export const headerText = (value: string): string => value.replace(UNSAFE, ' ').replace(/ {2,}/g, ' ').trim()

const NAME_MAX = 60
// = and ? are here so a name can't pass as an encoded word.
const SPECIALS = /[()<>[\]:;@\\,."=?]/

const shortName = (name: string): string => [...headerText(name.replace(INVISIBLE, ''))].slice(0, NAME_MAX).join('') || 'Someone'

// A display name that stays one name: quoted, with backslash escapes, when it holds characters
// that mail syntax gives a meaning to, such as a comma or a quote.
function displayName(text: string): string {
  return SPECIALS.test(text) ? `"${text.replace(/[\\"]/g, '\\$&')}"` : text
}

// "Ruth via Under Wraps", from the notification address.
export const notificationFrom = (name: string): string =>
  `${displayName(`${shortName(name)} via Under Wraps`)} <notifications@${env.MAIL_DOMAIN}>`

export const systemFrom = (local: string): string => `Under Wraps <${local}@${env.MAIL_DOMAIN}>`

export const replyAddress = (token: string): string => `reply+${token}@${env.MAIL_DOMAIN}`

// One id for every email about an idea, which is what lets mail apps group them.
export const threadId = (ideaId: string): string => `<idea-${ideaId}@${env.MAIL_DOMAIN}>`
export const newMessageId = (): string => `<${randomUUID()}@${env.MAIL_DOMAIN}>`

const NAME = /^[A-Za-z][A-Za-z0-9-]*$/

// The only way a template builds its headers. Empty values are left out.
export function headerSet(headers: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (!NAME.test(name)) throw new Error(`Bad header name ${JSON.stringify(name)}`)
    const clean = value === undefined ? '' : headerText(value)
    if (clean) out[name] = clean
  }
  return out
}
