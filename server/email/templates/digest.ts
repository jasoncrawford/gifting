import { today } from '../../../shared/calendar/dates.js'
import { linkFor, type LinkTo } from '../../auth/links.js'
import { isUuid } from '../../http.js'
import { Event } from '../../models/event.js'
import { Occurrence } from '../../models/occurrence.js'
import { Person } from '../../models/person.js'
import { ReplyToken } from '../../models/reply-token.js'
import { digestFor, type DigestEntry, type DigestIdea } from '../digest.js'
import { headerSet, newMessageId, replyAddress, systemFrom } from '../headers.js'
import { oneClickUrl, unsubscribeUrl } from '../unsubscribe.js'
import { MalformedPayload, Withheld, registerTemplate } from './index.js'
import { button, card, esc, footer, heading, linkLine, notice, page, subheading, type Part } from './layout.js'

const when = (value: unknown): Date => {
  const date = typeof value === 'string' ? new Date(value) : null
  if (!date || Number.isNaN(date.getTime())) throw new MalformedPayload('bad time')
  return date
}

// One line of what happened, in both forms. The wording for notes and changes of mind is the same
// as in the immediate emails.
function line(entry: DigestEntry, title: string): Part {
  const quoted = (said: string, text: string): Part => ({ html: `<strong>${esc(said)}</strong>: ${esc(`“${text}”`)}`, text: `${said}: “${text}”` })
  const plain = (text: string): Part => ({ html: esc(text), text })
  switch (entry.kind) {
    case 'added':
      return plain(entry.forSelf ? `${entry.by} added this idea for themselves.` : `${entry.by} suggested this idea.`)
    case 'comment':
      if (entry.text === '') return plain(`${entry.by} added a photo.`)
      return quoted(entry.note ? `${entry.by} added a note` : `${entry.by} commented`, entry.text)
    case 'decided':
      if (entry.decision === 'considering') return plain(`${entry.by} put this back to considering.`)
      return plain(entry.decision === 'yes'
        ? `${entry.by} decided yes.${entry.givers.length > 0 ? ` Giving: ${entry.givers.join(', ')}.` : ''}`
        : `${entry.by} decided no.`)
    case 'renamed':
      return plain(`${entry.by} renamed this idea.`)
    case 'changed_mind':
      return plain(`${entry.who} changed their mind about ${title}.`)
    case 'put_back':
      return plain(`${entry.who} put ${title} back on their list.`)
  }
}

// Payload: { eventId, since, until }. Only the window is stored; what it says is worked out here, as
// the person may read it now, so anything since hidden or deleted is gone and a person who can no longer
// see the event gets nothing. A digest with nothing to say is refused, and the outbox drops it.
registerTemplate('digest', async (payload, recipient, now) => {
  const { eventId, since, until } = payload as { eventId?: unknown; since?: unknown; until?: unknown }
  if (typeof eventId !== 'string' || !isUuid(eventId)) throw new MalformedPayload('bad event id')
  const [from, to] = [when(since), when(until)]
  const [person, event] = await Promise.all([Person.get(recipient.id), Event.getLive(eventId)])
  if (!person || !event) throw new Withheld('person or event gone')
  const content = await digestFor(person, event, from, now, to)
  if (!content) throw new Withheld('nothing to report')

  // Ideas can be added only to an occasion that hasn't passed. The event page shows the next one, or
  // the last when they all have, so with none to come the links would lead to a page that is closed.
  const current = Occurrence.current(await Occurrence.forEvent(event.id), today(now))
  const canAdd = current !== null && !current.isPast(now)

  const body: Part[] = [heading(`What's new in ${event.title}`)]
  for (const section of content.sections) {
    const { recipient: who } = section
    body.push(subheading(`For ${who.name}`))
    body.push(notice(`${who.name} can't see what the group says or suggests here.`))
    for (const idea of section.ideas) body.push(await ideaCard(idea, recipient, now))
    if (canAdd) body.push(linkLine(`Add an idea for ${who.name}`, await linkFor(recipient, `/events/${event.id}#add-${who.id}`, now)))
  }
  body.push(button(`Open ${event.title}`, await linkFor(recipient, `/events/${event.id}`, now)))

  const names = content.sections.map((s) => s.recipient.name)
  const { html, text } = page({
    title: `What's new in ${event.title}`,
    preheader: `Ideas and comments for ${names.join(', ')}.`,
    body,
    footer: footer(`You're getting this because you're on the daily digest for ${event.title}.`, [
      { label: 'Stop this digest', url: unsubscribeUrl(person.id, { kind: 'digest', eventId: event.id }) },
      { label: 'Stop all email from Under Wraps', url: unsubscribeUrl(person.id, { kind: 'all' }) },
    ]),
  })
  return {
    subject: `What's new in ${event.title}`,
    from: systemFrom('notifications'),
    // A plain reply can't be matched to an idea, so it is answered with how to use the links.
    replyTo: replyAddress(await ReplyToken.forDigest(person.id)),
    headers: headerSet({
      'Message-ID': newMessageId(),
      'List-Unsubscribe': `<${oneClickUrl(person.id, { kind: 'digest', eventId: event.id })}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'Auto-Submitted': 'auto-generated',
    }),
    html,
    text,
  }
})

async function ideaCard(idea: DigestIdea, person: LinkTo, now: Date): Promise<Part> {
  const reply = idea.replyable ? { label: 'Reply', url: await linkFor(person, `/ideas/${idea.id}#reply`, now) } : null
  return card(idea.title, idea.entries.map((e) => line(e, idea.title)), reply)
}
