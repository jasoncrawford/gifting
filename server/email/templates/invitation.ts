import { linkFor } from '../../auth/links.js'
import { isUuid } from '../../http.js'
import { Event } from '../../models/event.js'
import { Member } from '../../models/member.js'
import { Person } from '../../models/person.js'
import { headerSet, newMessageId, systemFrom } from '../headers.js'
import { MalformedPayload, Withheld, registerTemplate } from './index.js'
import { button, footer, heading, notice, page, paragraph } from './layout.js'

// Payload: { eventId, personId, inviterId }. Written from the person's toggles and the event's
// title alone; nothing in it depends on ideas, comments or decisions. Someone who only gets gifts
// has no access to the event and is sent nothing.
registerTemplate('invitation', async (payload, recipient, now) => {
  const { eventId, inviterId } = payload as { eventId?: unknown; inviterId?: unknown }
  if (typeof eventId !== 'string' || !isUuid(eventId)) throw new MalformedPayload('bad event id')
  const [event, member, inviter] = await Promise.all([
    Event.getLive(eventId),
    Member.get(eventId, recipient.id),
    typeof inviterId === 'string' && isUuid(inviterId) ? Person.get(inviterId) : null,
  ])
  if (!event || !member?.isParticipant) throw new Withheld('not a participant')
  const by = inviter && inviter.id !== recipient.id ? inviter.name : null

  const body = [
    heading(by ? `${by} added you to ${event.title}` : `You're on ${event.title}`),
    paragraph('Under Wraps is where friends and family share gift ideas for each other, with the ideas kept secret from whoever they are for.'),
    paragraph('You can suggest ideas for anyone on the list, comment on theirs, and see what the group is thinking.'),
    ...(member.getsGifts
      ? [
          notice("You're on the gift list too, so ideas for you stay hidden from you."),
          paragraph(
            "Add what you'd like to your wish list, and everyone else can see it. Anything other people suggest for you, and what they say about it, stays hidden, so there are still surprises. You can see everything about everyone else's gifts.",
          ),
        ]
      : []),
    paragraph("You don't need a password. The button signs you in, and so do the links in later emails."),
    button(`Open ${event.title}`, await linkFor(recipient.id, `/events/${event.id}`, now)),
  ]
  const { html, text } = page({
    title: by ? `${by} invited you to ${event.title}` : `You're invited to ${event.title}`,
    preheader: `Gift ideas for ${event.title}, kept secret from whoever they are for.`,
    body,
    footer: footer(by ? `You're getting this because ${by} added you to ${event.title}.` : `You're getting this because you were added to ${event.title}.`),
  })
  return {
    subject: by ? `${by} invited you to ${event.title}` : `You're invited to ${event.title}`,
    from: systemFrom('notifications'),
    headers: headerSet({ 'Message-ID': newMessageId(), 'Auto-Submitted': 'auto-generated' }),
    html,
    text,
  }
})
