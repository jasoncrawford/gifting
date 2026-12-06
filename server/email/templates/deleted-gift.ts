import { linkFor } from '../../auth/links.js'
import { isUuid } from '../../http.js'
import { Event } from '../../models/event.js'
import { Member } from '../../models/member.js'
import { Person } from '../../models/person.js'
import { headerSet, newMessageId, systemFrom } from '../headers.js'
import { oneClickUrl, unsubscribeUrl } from '../unsubscribe.js'
import { MalformedPayload, Withheld, registerTemplate } from './index.js'
import { button, footer, heading, notice, page, paragraph } from './layout.js'

// Payload: { title, recipientId, eventId, own }. The idea is gone by the time this is sent, so the
// payload carries what it needs, and the mail links to the event, not the idea. `own` is true for
// an idea the recipient made themselves, which they could see, so the notice says what they can't
// see: who was giving it. Givers already knew the title, but the person must still be on the event,
// and is never the person the gift was for.
registerTemplate('deleted_gift', async (payload, recipient, now) => {
  const { title, recipientId, eventId, own } = payload as {
    title?: unknown
    recipientId?: unknown
    eventId?: unknown
    own?: unknown
  }
  if (typeof title !== 'string' || typeof eventId !== 'string' || !isUuid(eventId) || typeof recipientId !== 'string' || !isUuid(recipientId)) {
    throw new MalformedPayload('bad payload')
  }
  // The person the gift was for is never told it existed.
  if (recipientId === recipient.id) throw new Withheld('the gift was for this person')
  const [event, member, giftFor, label] = await Promise.all([
    Event.getLive(eventId),
    Member.get(eventId, recipient.id),
    Person.get(recipientId),
    Person.labelsOn(eventId),
  ])
  if (!event || !member?.isParticipant) throw new Withheld('not on the event')
  if (!giftFor) throw new Withheld('recipient gone')
  const name = label(giftFor)
  const { html, text } = page({
    title: 'A gift you\'re giving was deleted',
    preheader: title,
    body: [
      heading("A gift you're giving was deleted"),
      notice(own === true ? `${name} can't see who was giving this.` : `${name} can't see this`),
      paragraph(`${title}, for ${name}, was deleted from ${event.title}.`),
      paragraph("You were down as a giver. It's gone for everyone, with its comments and photos. If you've already bought something for it, check with the group."),
      button('Open the event', await linkFor(recipient, `/events/${event.id}`, now)),
    ],
    footer: footer('You\'re getting this because you were down to give this gift.', [
      { label: 'Stop all email from Under Wraps', url: unsubscribeUrl(recipient.id, { kind: 'all' }) },
    ]),
  })
  return {
    subject: `A gift you're giving was deleted: ${title}`,
    from: systemFrom('notifications'),
    headers: headerSet({
      'Message-ID': newMessageId(),
      'List-Unsubscribe': `<${oneClickUrl(recipient.id, { kind: 'all' })}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'Auto-Submitted': 'auto-generated',
    }),
    html,
    text,
  }
})
