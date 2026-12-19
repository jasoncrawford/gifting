import { isUuid } from '../http.js'
import { Activity, type ActivityEntry } from '../models/activity.js'
import { Comment } from '../models/comment.js'
import type { Event } from '../models/event.js'
import { Idea } from '../models/idea.js'
import { Member } from '../models/member.js'
import { Occurrence } from '../models/occurrence.js'
import { Outbox } from '../models/outbox.js'
import { Person } from '../models/person.js'
import { canSeeComment, ideaAccess } from '../policy/visibility.js'

// What the daily digest says for one person: what happened in an event in a window of time, as
// that person is allowed to read it. It holds no links and no tokens, so it is the same every time
// it is built from the same facts.
export type DigestEntry =
  | { kind: 'added'; by: string; forSelf: boolean }
  // An empty text is a comment that is only a photo.
  | { kind: 'comment'; by: string; note: boolean; text: string }
  | { kind: 'decided'; by: string; decision: 'considering' | 'yes' | 'no'; givers: string[] }
  | { kind: 'renamed'; by: string }
  | { kind: 'changed_mind'; who: string }
  | { kind: 'put_back'; who: string }

export type DigestIdea = {
  id: string
  // The title now, which may not be the one it had when things happened.
  title: string
  // False once the occasion has passed: there is nothing to reply to.
  replyable: boolean
  entries: DigestEntry[]
}

// The photo is a public address that changes only when the person changes it, so it is a fact like the name.
// A recipient's `name` is what they are called in the digest; `fullName` gives their avatar's initials.
export type DigestSection = { recipient: { id: string; name: string; fullName: string; photoUrl: string | null }; ideas: DigestIdea[] }
export type DigestContent = { eventId: string; eventTitle: string; sections: DigestSection[] }

// Deletions are not here: the spec's list leaves them out, and an idea that is gone has nothing to open.
const KINDS = ['idea_added', 'comment_added', 'decided', 'renamed', 'withdrawn', 'restored']
const EXCERPT_CHARS = 280
const DECISIONS = ['considering', 'yes', 'no'] as const

const excerpt = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  const chars = [...flat]
  return chars.length <= EXCERPT_CHARS ? flat : `${chars.slice(0, EXCERPT_CHARS).join('').trimEnd()}…`
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

// Activity in `event` after `since` and up to `until`, as `person` may see it. Every idea goes
// through ideaAccess, so what is hidden from a recipient is not only left out of the text: it never
// decides whether there is a digest. Left out as well: the person's own actions, comments and changes
// of mind that went to them by email (or are queued to), comments deleted since, and ideas deleted since.
// `now` is for what depends on today. Null when nothing is left.
export async function digestFor(person: Person, event: Event, since: Date, now: Date, until: Date = now): Promise<DigestContent | null> {
  if (person.isDeleted || event.deletedAt !== null) return null
  const members = await Member.forEvent(event.id)
  const byPerson = new Map(members.map((m) => [m.personId, m]))
  if (!byPerson.get(person.id)?.isParticipant) return null

  const log = await Activity.between(event.id, KINDS, since, until)
  const ideas = new Map((await Idea.existing([...new Set(log.flatMap((a) => (a.ideaId ? [a.ideaId] : [])))])).map((x) => [x.idea.id, x]))
  const commentIdOf = (a: ActivityEntry) => str(a.details.commentId)
  const comments = new Map(
    (await Comment.live(log.flatMap((a) => (a.kind === 'comment_added' ? [commentIdOf(a) ?? ''] : [])))).map((c) => [c.id, c]),
  )
  // The latest decision and rename of each idea, by anyone: an older one has been overtaken.
  const latest = new Map<string, string>()
  for (const a of log) if ((a.kind === 'decided' || a.kind === 'renamed') && a.ideaId) latest.set(`${a.kind}:${a.ideaId}`, a.id)
  const received = await Outbox.onItsWay(
    log.flatMap((a) =>
      a.kind === 'comment_added'
        ? [`comment:${commentIdOf(a)}:${person.id}`]
        : a.kind === 'withdrawn' || a.kind === 'restored'
          ? [`change_of_mind:${a.id}:${person.id}`]
          : [],
    ),
  )

  type Item = { recipientId: string; idea: DigestIdea }
  const items = new Map<string, Item>()
  const names = new Set<string>()
  const pending: { at: ActivityEntry; ideaId: string; make: (name: (id: string) => string, known: (id: string) => boolean) => DigestEntry }[] = []
  for (const a of log) {
    if (!a.ideaId || a.actorId === person.id) continue
    const found = ideas.get(a.ideaId)
    if (!found) continue
    const { idea } = found
    const facts = Member.factsFrom(byPerson.get(idea.recipientId), idea)
    // Only ideas the person can see in the group's view. For a recipient that is never someone else's
    // idea for them, and never what others say about their own.
    if (ideaAccess(person.id, facts) !== 'group') continue
    let make: ((name: (id: string) => string, known: (id: string) => boolean) => DigestEntry) | null = null
    if (a.kind === 'idea_added') {
      make = (name) => ({ kind: 'added', by: name(a.actorId), forSelf: idea.isOwn })
    } else if (a.kind === 'comment_added') {
      const comment = comments.get(commentIdOf(a) ?? '')
      if (!comment || comment.ideaId !== idea.id || !canSeeComment(person.id, facts, comment.authorId)) continue
      if (received.has(`comment:${comment.id}:${person.id}`)) continue
      make = (name) => ({ kind: 'comment', by: name(comment.authorId), note: idea.isOwn && comment.authorId === idea.recipientId, text: excerpt(comment.body) })
      names.add(comment.authorId)
    } else if (a.kind === 'decided') {
      if (latest.get(`decided:${idea.id}`) !== a.id) continue
      const decision = DECISIONS.find((d) => d === a.details.decision)
      const givers = Array.isArray(a.details.giverIds) ? a.details.giverIds.filter((g): g is string => isUuid(g)) : []
      if (!decision) continue
      for (const g of givers) names.add(g)
      // Names are read now: a giver who has since been merged into someone else is no longer a person, and is left out.
      make = (name, known) => ({ kind: 'decided', by: name(a.actorId), decision, givers: givers.filter(known).map(name) })
    } else if (a.kind === 'renamed') {
      if (latest.get(`renamed:${idea.id}`) !== a.id) continue
      make = (name) => ({ kind: 'renamed', by: name(a.actorId) })
    } else if (a.kind === 'withdrawn' || a.kind === 'restored') {
      if (received.has(`change_of_mind:${a.id}:${person.id}`)) continue
      const who = idea.recipientId
      make = (name) => ({ kind: a.kind === 'withdrawn' ? 'changed_mind' : 'put_back', who: name(who) })
    }
    if (!make) continue
    names.add(a.actorId)
    names.add(idea.recipientId)
    pending.push({ at: a, ideaId: idea.id, make })
  }
  if (pending.length === 0) return null

  const [found, label] = await Promise.all([Person.getMany([...names]), Person.labelsOn(event.id)])
  const people = new Map(found.map((p) => [p.id, p]))
  const name = (id: string) => {
    const p = people.get(id)
    return p ? label(p) : 'Someone'
  }
  const known = (id: string) => people.has(id)
  for (const p of pending) {
    const { idea, occurrenceDate } = ideas.get(p.ideaId)!
    const item =
      items.get(idea.id) ??
      { recipientId: idea.recipientId, idea: { id: idea.id, title: idea.title, replyable: !Occurrence.isPastDate(occurrenceDate, now), entries: [] } }
    item.idea.entries.push(p.make(name, known))
    items.set(idea.id, item)
  }

  const sections = new Map<string, DigestSection>()
  for (const { recipientId, idea } of items.values()) {
    const section = sections.get(recipientId) ?? {
      recipient: {
        id: recipientId,
        name: name(recipientId),
        fullName: people.get(recipientId)?.name ?? name(recipientId),
        photoUrl: people.get(recipientId)?.photoUrl ?? null,
      },
      ideas: [],
    }
    section.ideas.push(idea)
    sections.set(recipientId, section)
  }
  return {
    eventId: event.id,
    eventTitle: event.title,
    sections: [...sections.values()].sort((a, b) => a.recipient.name.localeCompare(b.recipient.name) || (a.recipient.id < b.recipient.id ? -1 : 1)),
  }
}
