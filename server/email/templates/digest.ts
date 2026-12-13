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
import { button, esc, footer, heading, listSection, page, type ListItem, type Part } from './layout.js'

const when = (value: unknown): Date => {
  const date = typeof value === 'string' ? new Date(value) : null
  if (!date || Number.isNaN(date.getTime())) throw new MalformedPayload('bad time')
  return date
}

// What happened to one idea, under its title: the idea's name is already there, so no line repeats it.
// Events go on one muted line, a clause for each person ("Manjari suggested it, decided yes and added
// a photo · Sam renamed it"); comments and notes are quoted, each on its own line.
const listing = (names: string[]): string =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

// Who did it, and what they did, worded to follow their name.
function event(entry: Exclude<DigestEntry, { kind: 'comment' }>): [string, string] {
  switch (entry.kind) {
    case 'added':
      return [entry.by, entry.forSelf ? 'added it for themselves' : 'suggested it']
    case 'decided':
      if (entry.decision === 'considering') return [entry.by, 'put it back to considering']
      if (entry.decision === 'no') return [entry.by, 'decided no']
      return [entry.by, `decided yes${entry.givers.length > 0 ? ` (${listing(entry.givers)} giving)` : ''}`]
    case 'renamed':
      return [entry.by, 'renamed it']
    case 'changed_mind':
      return [entry.who, 'changed their mind']
    case 'put_back':
      return [entry.who, 'put it back on their list']
  }
}

function lines(entries: DigestEntry[]): { status: Part | null; quotes: Part[] } {
  // An idea added in this digest is only ever seen by its current title, so its renames say nothing.
  const isNew = entries.some((e) => e.kind === 'added')
  const deeds = new Map<string, string[]>()
  const quotes: Part[] = []
  const did = ([who, what]: [string, string]) => deeds.set(who, [...(deeds.get(who) ?? []), what])
  for (const e of entries) {
    if (e.kind === 'renamed' && isNew) continue
    if (e.kind !== 'comment') did(event(e))
    else if (e.text === '') did([e.by, 'added a photo'])
    else {
      const said = e.note ? `${e.by}'s note` : e.by
      quotes.push({ html: `<strong>${esc(said)}:</strong> ${esc(`“${e.text}”`)}`, text: `${said}: “${e.text}”` })
    }
  }
  const status = [...deeds].map(([who, what]) => `${who} ${listing(what)}`).join(' · ')
  return { status: status === '' ? null : { html: esc(status), text: status }, quotes }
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
    body.push(
      listSection({
        title: `For ${who.name}`,
        note: `secret from ${who.name}`,
        action: canAdd
          ? { label: 'Add idea', textLabel: `Add an idea for ${who.name}`, url: await linkFor(recipient, `/events/${event.id}#add-${who.id}`, now) }
          : null,
        items: await Promise.all(section.ideas.map((idea) => ideaItem(idea, recipient, now))),
      }),
    )
  }
  body.push(button(`Open ${event.title}`, await linkFor(recipient, `/events/${event.id}`, now)))

  const { html, text } = page({
    title: `What's new in ${event.title}`,
    preheader: content.sections.map((s) => `For ${s.recipient.name}: ${s.ideas.map((i) => i.title).join(', ')}`).join(' · '),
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

async function ideaItem(idea: DigestIdea, person: LinkTo, now: Date): Promise<ListItem> {
  const action = idea.replyable ? { label: 'Reply', url: await linkFor(person, `/ideas/${idea.id}#reply`, now) } : null
  return { title: idea.title, ...lines(idea.entries), action }
}
