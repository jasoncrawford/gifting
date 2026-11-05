import { today, parseDate } from '../../../shared/calendar/dates.js'
import { linkFor } from '../../auth/links.js'
import { isUuid } from '../../http.js'
import { Event } from '../../models/event.js'
import { Member } from '../../models/member.js'
import { Occurrence } from '../../models/occurrence.js'
import { headerSet, newMessageId, systemFrom } from '../headers.js'
import { oneClickUrl, unsubscribeUrl } from '../unsubscribe.js'
import { MalformedPayload, Withheld, registerTemplate } from './index.js'
import { button, footer, heading, page, paragraph } from './layout.js'

const DAY_MS = 86_400_000
const long = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' })

const utc = (date: string): number => {
  const p = parseDate(date)
  if (!p) throw new MalformedPayload('bad date')
  return Date.UTC(p.y, p.m - 1, p.d)
}

// Payload: { occurrenceId }. The same for everyone on the event apart from the line about their own
// wish list, and built from the event's title and date and the person's toggles alone: no counts, and
// nothing from ideas, comments or decisions, so it can't tell a recipient what is hidden from them.
registerTemplate('reminder', async (payload, recipient, now) => {
  const { occurrenceId } = payload as { occurrenceId?: unknown }
  if (typeof occurrenceId !== 'string' || !isUuid(occurrenceId)) throw new MalformedPayload('bad occurrence id')
  const occurrence = await Occurrence.get(occurrenceId)
  if (!occurrence || occurrence.isPast(now)) throw new Withheld('gone or past')
  const [event, member] = await Promise.all([Event.getLive(occurrence.eventId), Member.get(occurrence.eventId, recipient.id)])
  if (!event || !member?.isParticipant) throw new Withheld('not a participant')

  // Whether anyone else is getting gifts. The member list is visible to everyone on the event, so
  // this says nothing that is hidden from the recipient.
  const others = (await Member.current(occurrence.eventId)).some((m) => m.getsGifts && m.personId !== recipient.id)
  const days = Math.round((utc(occurrence.date) - utc(today(now))) / DAY_MS)
  const soon = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`
  const dated = long.format(new Date(utc(occurrence.date)))
  const subject = `${event.title} is ${soon}`
  const { html, text } = page({
    title: subject,
    preheader: `${event.title} is on ${dated}.`,
    body: [
      heading(subject),
      paragraph(`${event.title} is on ${dated}.`),
      ...(others ? [paragraph('There is still time to suggest ideas for the others, and to see what the group is thinking.')] : []),
      ...(member.getsGifts
        ? [paragraph(`${others ? "You're on the gift list too. " : ''}Add what you'd love to your wish list; what anyone else suggests for you stays hidden from you.`)]
        : []),
      button(`Open ${event.title}`, await linkFor(recipient.id, `/events/${event.id}`, now)),
    ],
    footer: footer(`You're getting this because you're on ${event.title}.`, [
      { label: 'Stop all email from Under Wraps', url: unsubscribeUrl(recipient.id, { kind: 'all' }) },
    ]),
  })
  return {
    subject,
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
