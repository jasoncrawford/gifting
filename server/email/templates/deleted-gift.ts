import { linkFor } from '../../auth/links.js'
import { isUuid } from '../../http.js'
import { Event } from '../../models/event.js'
import { Member } from '../../models/member.js'
import { headerSet, newMessageId, systemFrom } from '../headers.js'
import { oneClickUrl, unsubscribeUrl } from '../unsubscribe.js'
import { Withheld, registerTemplate } from './index.js'
import { button, footer, heading, notice, page, paragraph } from './layout.js'

// Payload: { title, recipientName, eventId }. The idea is gone by the time this is sent, so the
// payload carries what it needs, and the mail links to the event, not the idea. Givers already
// knew the title, but the person must still be on the event.
registerTemplate('deleted_gift', async (payload, recipient, now) => {
  const { title, recipientName, eventId } = payload as { title?: unknown; recipientName?: unknown; eventId?: unknown }
  if (typeof title !== 'string' || typeof eventId !== 'string' || !isUuid(eventId)) throw new Withheld('bad payload')
  const [event, member] = await Promise.all([Event.getLive(eventId), Member.get(eventId, recipient.id)])
  if (!event || !member?.isParticipant) throw new Withheld('not on the event')
  const name = typeof recipientName === 'string' ? recipientName : ''
  const { html, text } = page({
    title: 'A gift you\'re giving was deleted',
    preheader: title,
    body: [
      heading("A gift you're giving was deleted"),
      ...(name ? [notice(`${name} can't see this`)] : []),
      paragraph(name ? `${title}, for ${name}, was deleted from ${event.title}.` : `${title} was deleted from ${event.title}.`),
      paragraph("You were down as a giver. It's gone for everyone, with its comments and photos. If you've already bought something for it, check with the group."),
      button('Open the event', await linkFor(recipient.id, `/events/${event.id}`, now)),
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
