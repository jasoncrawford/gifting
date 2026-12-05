import { linkFor } from '../../auth/links.js'
import { isUuid } from '../../http.js'
import { Event } from '../../models/event.js'
import { Idea } from '../../models/idea.js'
import { Person, type Labels } from '../../models/person.js'
import { ReplyToken } from '../../models/reply-token.js'
import { Subscription } from '../../models/subscription.js'
import type { IdeaFacts } from '../../policy/visibility.js'
import { headerSet, newMessageId, replyAddress, threadId } from '../headers.js'
import { oneClickUrl, unsubscribeUrl, type UnsubscribeScope } from '../unsubscribe.js'
import { footer, type Part } from './layout.js'
import { MalformedPayload, Withheld, type Recipient } from './index.js'

// What every email in an idea's thread has in common: who may get it, the subject and thread
// ids that make mail apps group it, the reply address, and the unsubscribe links.
export type IdeaThread = {
  idea: Idea
  facts: IdeaFacts
  giftFor: Person
  // What the event calls each person.
  label: Labels
  subject: string
  replyTo: string
  headers: Record<string, string>
  openUrl: string
  footer: Part
}

// Reads the idea as the recipient sees it now. Anything short of a participant with group access
// to it is refused, so a mail can't outlive what its reader is allowed to see.
//
// A mail that goes to givers who never subscribed (a change of mind) passes `reachesGivers`: for
// someone not subscribed, the idea-level stop would not stop it, so the mail offers the all-email stop.
export async function ideaThread(
  ideaId: unknown,
  recipient: Recipient,
  now: Date,
  opts: { reachesGivers?: boolean } = {},
): Promise<IdeaThread> {
  if (typeof ideaId !== 'string' || !isUuid(ideaId)) throw new MalformedPayload('bad idea id')
  const person = await Person.get(recipient.id)
  const found = person && (await Idea.resolve(person, ideaId))
  if (!found || found.access !== 'group') throw new Withheld('idea not in group view')
  const { idea, facts } = found
  const [event, giftFor, label] = await Promise.all([Event.getLive(idea.eventId), Person.get(idea.recipientId), Person.labelsOn(idea.eventId)])
  if (!event || !giftFor) throw new Withheld('event or recipient gone')
  // Only now that the mail will be made: a refused one leaves no token behind.
  const token = await ReplyToken.forPerson(recipient.id, idea.id)
  const scope: UnsubscribeScope =
    opts.reachesGivers && !(await Subscription.isOn(idea.id, recipient.id))
      ? { kind: 'all' }
      : { kind: 'idea', ideaId: idea.id }
  const thread = threadId(idea.id)
  return {
    idea,
    facts,
    giftFor,
    label,
    // Fixed when the idea was made, so a rename never splits the thread.
    subject: idea.emailSubject,
    replyTo: replyAddress(token),
    headers: headerSet({
      'Message-ID': newMessageId(),
      References: thread,
      'In-Reply-To': thread,
      'List-Unsubscribe': `<${oneClickUrl(recipient.id, scope)}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'Auto-Submitted': 'auto-generated',
    }),
    openUrl: await linkFor(recipient, `/ideas/${idea.id}`, now),
    footer:
      scope.kind === 'all'
        ? footer("You're getting this because you're down to give this gift.", [
            { label: 'Stop all email from Under Wraps', url: unsubscribeUrl(recipient.id, scope) },
          ])
        : footer("You're getting this because you follow this idea or are down to give it.", [
            { label: 'Stop emails about this idea', url: unsubscribeUrl(recipient.id, scope) },
            { label: 'Stop all email from Under Wraps', url: unsubscribeUrl(recipient.id, { kind: 'all' }) },
          ]),
  }
}
