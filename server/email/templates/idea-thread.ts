import { linkFor } from '../../auth/links.js'
import { isUuid } from '../../http.js'
import { Event } from '../../models/event.js'
import { Idea } from '../../models/idea.js'
import { Person } from '../../models/person.js'
import { ReplyToken } from '../../models/reply-token.js'
import type { IdeaFacts } from '../../policy/visibility.js'
import { headerSet, newMessageId, replyAddress, threadId } from '../headers.js'
import { oneClickUrl, unsubscribeUrl } from '../unsubscribe.js'
import { footer, type Part } from './layout.js'
import { Withheld, type Recipient } from './index.js'

// What every email in an idea's thread has in common: who may get it, the subject and thread
// ids that make mail apps group it, the reply address, and the unsubscribe links.
export type IdeaThread = {
  idea: Idea
  facts: IdeaFacts
  eventTitle: string
  giftFor: Person
  subject: string
  replyTo: string
  headers: Record<string, string>
  openUrl: string
  footer: Part
}

// Reads the idea as the recipient sees it now. Anything short of a participant with group access
// to it is refused, so a mail can't outlive what its reader is allowed to see.
export async function ideaThread(ideaId: unknown, recipient: Recipient, now: Date): Promise<IdeaThread> {
  if (typeof ideaId !== 'string' || !isUuid(ideaId)) throw new Withheld('bad idea id')
  const person = await Person.get(recipient.id)
  const found = person && (await Idea.resolve(person, ideaId))
  if (!found || found.access !== 'group') throw new Withheld('idea not in group view')
  const { idea, facts } = found
  const [event, giftFor, token] = await Promise.all([
    Event.getLive(idea.eventId),
    Person.get(idea.recipientId),
    ReplyToken.forPerson(recipient.id, idea.id),
  ])
  if (!event || !giftFor) throw new Withheld('event or recipient gone')
  const thread = threadId(idea.id)
  return {
    idea,
    facts,
    eventTitle: event.title,
    giftFor,
    // Fixed when the idea was made, so a rename never splits the thread.
    subject: idea.emailSubject,
    replyTo: replyAddress(token),
    headers: headerSet({
      'Message-ID': newMessageId(),
      References: thread,
      'In-Reply-To': thread,
      'List-Unsubscribe': `<${oneClickUrl(recipient.id, { kind: 'idea', ideaId: idea.id })}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'Auto-Submitted': 'auto-generated',
    }),
    openUrl: await linkFor(recipient.id, `/ideas/${idea.id}`, now),
    footer: footer("You're getting this because you follow this idea or are down to give it.", [
      { label: 'Stop emails about this idea', url: unsubscribeUrl(recipient.id, { kind: 'idea', ideaId: idea.id }) },
      { label: 'Stop all email from Under Wraps', url: unsubscribeUrl(recipient.id, { kind: 'all' }) },
    ]),
  }
}
