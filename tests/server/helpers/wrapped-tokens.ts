import { emailChangeLinkFor, linkFor, sensitiveLinkFor } from '../../../server/auth/links.js'
import { Person } from '../../../server/models/person.js'
import { replyAddress } from '../../../server/email/headers.js'
import { unsubscribeUrl } from '../../../server/email/unsubscribe.js'
import { env } from '../../../server/env.js'
import { ReplyToken } from '../../../server/models/reply-token.js'

export type WrappedToken = { label: string; text: string; secret: string }

const afterMark = (url: string, mark: string) => url.slice(url.indexOf(mark) + mark.length)

// Real tokens, in the shapes the app sends them, broken across lines where a mail app might break
// them. Each of these slips past a scrub that needs the host and the path on one line.
export async function wrappedTokens(personId: string, ideaId: string, now: Date): Promise<WrappedToken[]> {
  const base = env.APP_URL
  const person = (await Person.get(personId))!
  const link = await linkFor(person, `/ideas/${ideaId}`, now)
  const sensitive = afterMark(await sensitiveLinkFor(person, now), 'sensitive=')
  const confirm = afterMark(await emailChangeLinkFor(personId, `new-${personId}@example.test`, person.email!, now), 'confirmEmail=')
  const unsub = afterMark(unsubscribeUrl(personId, { kind: 'all' }), 't=')
  const reply = await ReplyToken.forPerson(personId, ideaId)
  const domain = replyAddress(reply).split('@')[1]

  const t = afterMark(link, '/l/').split('?')[0]
  const next = link.slice(link.indexOf('?'))
  const forms = (kind: string, secret: string, texts: string[]): WrappedToken[] =>
    texts.map((text, i) => ({ label: `${kind} ${i + 1}: ${JSON.stringify(text.replace(secret, 'T'))}`, text, secret }))

  return [
    ...forms('sign-in', t, [
      `${base}/l/\n${t}${next}`,
      `${base}/\nl/${t}${next}`,
      `${base}\n/l/${t}${next}`,
      `${base.slice(0, 10)}\n${base.slice(10)}/l/${t}${next}`,
      `${base}/l/${t.slice(0, 20)}\n${t.slice(20)}${next}`,
      `(${t})`,
      `token:${t}`,
      `${t}?next=x`,
      t,
    ]),
    ...forms('sensitive', sensitive, [
      `${base}/settings?\nsensitive=${sensitive}`,
      `${base}/settings\n?sensitive=${sensitive}`,
      `${base}/settings?sensitive=\n${sensitive}`,
      `${base}/settings?sensitive=${sensitive.slice(0, 9)}\n${sensitive.slice(9)}`,
    ]),
    ...forms('confirmEmail', confirm, [
      `${base}/settings?\nconfirmEmail=${confirm}`,
      `${base}/settings\n?confirmEmail=${confirm}`,
      `${base}/settings?confirmEmail=${confirm.slice(0, 30)}\n${confirm.slice(30)}`,
    ]),
    ...forms('unsubscribe', unsub, [
      `${base}/unsubscribe\n?t=${unsub}`,
      `${base}/unsubscribe?\nt=${unsub}`,
      `${base}/unsubscribe?t=${unsub.slice(0, 15)}\n${unsub.slice(15)}`,
      unsub,
    ]),
    ...forms('reply address', reply, [
      `reply+${reply}\n@${domain}`,
      `reply+${reply.slice(0, 10)}\n${reply.slice(10)}@${domain}`,
      reply,
    ]),
  ]
}

// Whether the secret is there, line breaks or not.
export const holds = (text: string, secret: string): boolean => text.replace(/\s/g, '').includes(secret)
