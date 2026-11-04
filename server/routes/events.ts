import { Hono } from 'hono'
import { requireViewer } from '../auth/session.js'
import { isDate, parseDate, parseRecurrence, type Recurrence } from '../calendar/dates.js'
import { OCCASIONS, occasionFor, upcomingDate } from '../calendar/occasions.js'
import { now } from '../clock.js'
import { HttpError, NOT_FOUND_BODY, parseEmail, readJson } from '../http.js'
import { mutate, type MutationCtx } from '../mutate.js'
import { Event } from '../models/event.js'
import { Member } from '../models/member.js'
import { Occurrence } from '../models/occurrence.js'
import { Person } from '../models/person.js'
import { RateLimit } from '../models/rate-limit.js'
import { service } from '../supabase.js'
import { personRef, today } from './people.js'

export const eventRoutes = new Hono()

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const INVITES_PER_DAY = 50
const MAX_PEOPLE = 100
const KINDS = [...OCCASIONS.map((o) => o.kind), 'birthday', 'anniversary', 'other_annual', 'one_time']
const DATED_KINDS = ['birthday', 'anniversary', 'other_annual', 'one_time']

// The one 404: same status and body as every hidden and nonexistent case.
const hidden = () => new HttpError(404, NOT_FOUND_BODY)
const bad = (error: string) => new HttpError(400, { error })
const forbidden = (error: string) => new HttpError(403, { error })

type Toggles = { getsGifts: boolean; participates: boolean }

// The viewer must be a current participant of a live event. Everyone else, including a
// recipient who doesn't participate and someone who was removed, gets the standard 404.
async function gate(viewerId: string, eventId: string, tx?: MutationCtx['tx']) {
  if (!UUID.test(eventId)) throw hidden()
  const event = await Event.getLive(eventId, tx)
  const member = event ? await Member.get(eventId, viewerId, tx) : null
  if (!event || !member?.isParticipant) throw hidden()
  return { event, member }
}

function flag(body: Record<string, unknown>, key: string): boolean | undefined {
  if (!(key in body) || body[key] === undefined) return undefined
  if (typeof body[key] !== 'boolean') throw bad(`${key} must be true or false.`)
  return body[key]
}

function parseTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.trim() : ''
  if (!title || title.length > 100) throw bad('Enter a title.')
  return title
}

// A new entry for the people list: a contact by id, or a name with an optional email.
type Entry = { personId: string; toggles: Toggles | null } | { name: string; email: string | null; toggles: Toggles }

function parseEntry(raw: unknown): Entry {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw bad('Each person needs a name or an id.')
  const body = raw as Record<string, unknown>
  const getsGifts = flag(body, 'getsGifts')
  const participates = flag(body, 'participates')
  if (typeof body.personId === 'string') {
    if (!UUID.test(body.personId)) throw hidden()
    return {
      personId: body.personId,
      toggles: getsGifts === undefined && participates === undefined
        ? null
        : { getsGifts: getsGifts ?? false, participates: participates ?? false },
    }
  }
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 100) throw bad('Enter a name.')
  const email = typeof body.email === 'string' && body.email.trim() === '' ? null : body.email == null ? null : parseEmail(body.email)
  return { name, email, toggles: { getsGifts: getsGifts ?? false, participates: participates ?? false } }
}

// Turns an entry into a person. A name with an address that already belongs to someone
// gives that person, with their own name: the response never says whether they have an account.
async function resolve(entry: Entry, viewer: Person, tx: MutationCtx['tx']): Promise<{ person: Person } & Toggles> {
  let person: Person
  let toggles: Toggles
  if ('personId' in entry) {
    // Only people the viewer already shares an event with, or the viewer. Anyone else is "not found".
    const known = entry.personId === viewer.id || (await Person.isContactOf(viewer.id, entry.personId, tx))
    const found = known ? await Person.get(entry.personId, tx) : null
    if (!found) throw hidden()
    person = found
    toggles = entry.toggles ?? { getsGifts: false, participates: true }
  } else {
    toggles = entry.toggles
    if (!toggles.getsGifts && !toggles.participates) throw bad('Turn on gets gifts or participates.')
    if (!entry.email && toggles.participates) throw bad('Someone who takes part needs an email address.')
    person = entry.email ? await Person.ensure({ name: entry.name, email: entry.email }, tx) : await Person.createGiftsOnly(entry.name, tx)
  }
  if (!toggles.getsGifts && !toggles.participates) throw bad('Turn on gets gifts or participates.')
  if (toggles.participates && !person.email) throw bad('Someone who takes part needs an email address.')
  return { person, ...toggles }
}

// Invitations are limited, and only a viewer with a confirmed email may send them.
function inviter(viewer: Person, eventId: string, ctx: MutationCtx) {
  let confirmed: boolean | undefined
  return async (person: Person) => {
    if (person.id === viewer.id) return
    if (confirmed === undefined) {
      const user = viewer.authUserId ? (await service.auth.admin.getUserById(viewer.authUserId)).data.user : null
      confirmed = !!user?.email_confirmed_at
    }
    if (!confirmed) throw forbidden('Confirm your email address before inviting people.')
    // Inside the transaction, so a refused request leaves nothing behind, including the count.
    if (!(await RateLimit.hit(`invite:${viewer.id}`, INVITES_PER_DAY, 86400, ctx.now, ctx.tx))) {
      throw new HttpError(429, { error: 'You can invite up to 50 people a day. Try again tomorrow.' })
    }
    await ctx.queueEmail({
      personId: person.id,
      kind: 'invitation',
      dedupeKey: `invitation:${eventId}:${person.id}`,
      payload: { eventId, personId: person.id, inviterId: viewer.id },
      sendNow: true,
    })
  }
}

function memberView(event: Event, member: Member, person: Person) {
  return {
    person: personRef(person),
    getsGifts: member.getsGifts,
    participates: member.participates,
    isCreator: person.id === event.creatorId,
    canCorrectName: !person.hasSignedIn,
    emailProblem: person.emailStatus !== 'ok',
    emailKnown: person.email !== null,
  }
}

function parseNewEvent(body: Record<string, unknown>, at: Date) {
  const kind = typeof body.kind === 'string' ? body.kind : ''
  if (!KINDS.includes(kind)) throw bad('Pick an occasion.')
  const known = occasionFor(kind)
  const title = known && body.title === undefined ? known.title : parseTitle(body.title)
  const day = today(at)
  if (known) return { kind, title, recurrence: known.recurrence, date: upcomingDate(known.recurrence, day) }

  if (!DATED_KINDS.includes(kind)) throw bad('Pick an occasion.')
  if (!isDate(body.date)) throw bad('Pick a date.')
  if (body.date < day) throw bad("Pick a date that hasn't passed.")
  const p = parseDate(body.date)!
  let recurrence: Recurrence = kind === 'one_time' ? { type: 'none' } : { type: 'fixed', month: p.m, day: p.d }
  if (kind !== 'one_time' && body.recurrence !== undefined) {
    const given = parseRecurrence(body.recurrence)
    if (!given) throw bad('That repeat rule is not valid.')
    recurrence = given
  }
  return { kind, title, recurrence, date: body.date }
}

eventRoutes.get('/', async (c) => {
  const viewer = await requireViewer(c)
  const scope = c.req.query('scope') ?? 'upcoming'
  if (scope !== 'upcoming' && scope !== 'past') throw bad('scope must be upcoming or past.')
  const rows = await Event.listFor(viewer.id, scope, today(now()))
  return c.json({
    events: rows.map((r) => ({
      id: r.id, title: r.title, kind: r.kind, image: r.image, date: r.date, occurrenceId: r.occurrenceId,
    })),
  })
})

eventRoutes.post('/', async (c) => {
  const viewer = await requireViewer(c)
  const body = await readJson(c)
  const at = now()
  const spec = parseNewEvent(body, at)
  const raw = body.people ?? []
  if (!Array.isArray(raw) || raw.length > MAX_PEOPLE) throw bad(`Add up to ${MAX_PEOPLE} people.`)
  const entries = raw.map(parseEntry)

  const created = await mutate(async (ctx) => {
    const event = await Event.create({ creatorId: viewer.id, title: spec.title, kind: spec.kind, recurrence: spec.recurrence }, ctx.tx)
    const occurrence = await Occurrence.create(event.id, spec.date, ctx.tx)

    // One row for each person, however many times they were listed. The creator always participates.
    const wanted = new Map<string, { person: Person } & Toggles>([
      [viewer.id, { person: viewer, getsGifts: false, participates: true }],
    ])
    for (const entry of entries) {
      const r = await resolve(entry, viewer, ctx.tx)
      const have = wanted.get(r.person.id)
      wanted.set(r.person.id, have
        ? { person: have.person, getsGifts: have.getsGifts || r.getsGifts, participates: have.participates || r.participates }
        : r)
    }
    const invite = inviter(viewer, event.id, ctx)
    for (const { person, getsGifts, participates } of wanted.values()) {
      await Member.join(event.id, person.id, { getsGifts, participates }, ctx.now, ctx.tx)
      if (participates) await invite(person)
    }
    await ctx.log({ eventId: event.id, actorId: viewer.id, kind: 'event_created', details: { kind: spec.kind } })
    ctx.signal({ kind: 'members_changed', eventId: event.id, actorId: viewer.id, idea: null })
    return { id: event.id, occurrenceId: occurrence.id }
  }, { now: at })
  return c.json(created, 201)
})

eventRoutes.get('/:id', async (c) => {
  const viewer = await requireViewer(c)
  const { event, member } = await gate(viewer.id, c.req.param('id'))
  const at = now()
  const occurrences = await Occurrence.forEvent(event.id)
  const current = Occurrence.current(occurrences, today(at))
  const members = await Member.current(event.id)
  const people = new Map((await Person.getMany(members.map((m) => m.personId))).map((p) => [p.id, p]))
  return c.json({
    id: event.id,
    title: event.title,
    kind: event.kind,
    image: event.image,
    recurrence: event.recurrence,
    occurrenceId: current?.id ?? null,
    date: current?.date ?? null,
    pastOccurrences: occurrences
      .filter((o) => o.id !== current?.id && o.date < today(at))
      .map((o) => ({ id: o.id, date: o.date })),
    viewerIsCreator: viewer.id === event.creatorId,
    viewerDigestOn: member.digestOn,
    members: members.map((m) => memberView(event, m, people.get(m.personId)!)),
  })
})

eventRoutes.patch('/:id', async (c) => {
  const viewer = await requireViewer(c)
  const body = await readJson(c)
  const at = now()
  const title = 'title' in body ? parseTitle(body.title) : undefined
  const date = 'date' in body ? body.date : undefined
  if (date !== undefined && !isDate(date)) throw bad('Pick a date.')
  let recurrence: Recurrence | undefined
  if ('recurrence' in body) {
    const parsed = parseRecurrence(body.recurrence)
    if (!parsed) throw bad('That repeat rule is not valid.')
    recurrence = parsed
  }

  await mutate(async (ctx) => {
    const { event } = await gate(viewer.id, c.req.param('id'), ctx.tx)
    // Any participant edits an event, but only its creator can stop it repeating.
    const stops = recurrence?.type === 'none' && (event.recurrence as Recurrence).type !== 'none'
    if (stops && event.creatorId !== viewer.id) throw forbidden('Only the person who made this event can stop it repeating.')
    await event.update({ title, recurrence }, at, ctx.tx)
    if (date !== undefined) {
      const current = Occurrence.current(await Occurrence.forEvent(event.id, ctx.tx), today(at))
      if (current && current.date !== date) {
        try {
          // A savepoint, so the clash doesn't abort the whole transaction before we answer.
          await ctx.tx.savepoint((sp) => current.setDate(date as string, at, sp))
        } catch (err) {
          if (err instanceof Error && 'code' in err && err.code === '23505') {
            throw new HttpError(409, { error: 'This event already has an occurrence on that date.' })
          }
          throw err
        }
      }
    }
    await ctx.log({ eventId: event.id, actorId: viewer.id, kind: 'event_updated' })
    ctx.signal({ kind: 'event_changed', eventId: event.id, actorId: viewer.id, idea: null })
  }, { now: at })
  return c.json({ ok: true })
})

eventRoutes.delete('/:id', async (c) => {
  const viewer = await requireViewer(c)
  const at = now()
  await mutate(async (ctx) => {
    const { event } = await gate(viewer.id, c.req.param('id'), ctx.tx)
    if (event.creatorId !== viewer.id) throw forbidden('Only the person who made this event can delete it.')
    await event.softDelete(at, ctx.tx)
    await ctx.log({ eventId: event.id, actorId: viewer.id, kind: 'event_deleted' })
    ctx.signal({ kind: 'event_changed', eventId: event.id, actorId: viewer.id, idea: null })
  }, { now: at })
  return c.json({ ok: true })
})

eventRoutes.post('/:id/members', async (c) => {
  const viewer = await requireViewer(c)
  const entry = parseEntry(await readJson(c))
  const at = now()
  const view = await mutate(async (ctx) => {
    const { event } = await gate(viewer.id, c.req.param('id'), ctx.tx)
    const { person, getsGifts, participates } = await resolve(entry, viewer, ctx.tx)
    const member = await Member.join(event.id, person.id, { getsGifts, participates }, at, ctx.tx)
    if (!member) throw new HttpError(409, { error: `${person.name} is already on this event.` })
    if (participates) await inviter(viewer, event.id, ctx)(person)
    await ctx.log({ eventId: event.id, actorId: viewer.id, kind: 'member_added', details: { personId: person.id } })
    ctx.signal({ kind: 'members_changed', eventId: event.id, actorId: viewer.id, idea: null })
    return memberView(event, member, person)
  }, { now: at })
  return c.json({ member: view }, 201)
})

eventRoutes.patch('/:id/members/:personId', async (c) => {
  const viewer = await requireViewer(c)
  const body = await readJson(c)
  const at = now()
  const targetId = c.req.param('personId')
  const getsGifts = flag(body, 'getsGifts')
  const participates = flag(body, 'participates')
  const digestOn = flag(body, 'digestOn')
  const name = 'name' in body ? (typeof body.name === 'string' ? body.name.trim() : '') : undefined
  if (name !== undefined && (!name || name.length > 100)) throw bad('Enter a name.')
  const email = 'email' in body ? parseEmail(body.email) : undefined

  const result = await mutate(async (ctx) => {
    const { event } = await gate(viewer.id, c.req.param('id'), ctx.tx)
    const isViewer = targetId === viewer.id
    const isCreator = event.creatorId === viewer.id
    if (!UUID.test(targetId)) throw hidden()
    let member = await Member.get(event.id, targetId, ctx.tx)
    let person = member && member.removedAt === null ? await Person.get(targetId, ctx.tx) : null
    if (!member || !person) throw hidden()

    if (digestOn !== undefined) {
      if (!isViewer) throw forbidden('You can only change your own digest.')
      await member.update({ digestOn }, at, ctx.tx)
    }

    if (name !== undefined) {
      if (person.hasSignedIn) throw forbidden('Only they can change their name, in their account settings.')
      await person.update({ name }, at, ctx.tx)
      person = (await Person.get(person.id, ctx.tx))!
    }

    if (email !== undefined) {
      if (person.email !== null) throw bad('This person already has an email address.')
      if (person.hasSignedIn) throw forbidden('This person has already signed in.')
      const holder = await Person.findByEmail(email, ctx.tx)
      if (holder) {
        // The address has an account (or a person): the two become one, and the existing name is shown.
        await person.mergeInto(holder, ctx.tx)
        person = holder
      } else {
        await person.changeEmail(email, at, ctx.tx)
        person = (await Person.get(person.id, ctx.tx))!
      }
      member = (await Member.get(event.id, person.id, ctx.tx))!
    }

    const nextGets = getsGifts ?? member.getsGifts
    const nextParticipates = participates ?? member.participates
    const turnsOff = member.participates && !nextParticipates
    const turnsOn = !member.participates && nextParticipates
    if (turnsOff && !isViewer && !isCreator) throw forbidden("Only the person who made this event can turn off someone else's participation.")
    if (turnsOff && person.id === event.creatorId) throw bad('The person who made this event has to keep taking part.')
    if (turnsOn && !person.email) throw bad('Someone who takes part needs an email address.')

    // A person leaving (their own participation off, nothing else on) is removed.
    if (!nextGets && !nextParticipates) {
      if (!(turnsOff && isViewer)) throw bad('Keep gets gifts or participates on. To take someone off the event, remove them.')
      await member.remove(at, ctx.tx)
      await ctx.log({ eventId: event.id, actorId: viewer.id, kind: 'member_left', details: { personId: person.id } })
      ctx.signal({ kind: 'members_changed', eventId: event.id, actorId: viewer.id, idea: null })
      return null
    }

    if (nextGets !== member.getsGifts || nextParticipates !== member.participates) {
      await member.update({ getsGifts: nextGets, participates: nextParticipates }, at, ctx.tx)
      if (turnsOn) await inviter(viewer, event.id, ctx)(person)
    }
    const fresh = (await Member.get(event.id, person.id, ctx.tx))!
    await ctx.log({ eventId: event.id, actorId: viewer.id, kind: 'member_changed', details: { personId: person.id } })
    ctx.signal({ kind: 'members_changed', eventId: event.id, actorId: viewer.id, idea: null })
    return memberView(event, fresh, person)
  }, { now: at })
  return c.json(result ? { member: result } : { left: true })
})

eventRoutes.delete('/:id/members/:personId', async (c) => {
  const viewer = await requireViewer(c)
  const at = now()
  const targetId = c.req.param('personId')
  await mutate(async (ctx) => {
    const { event } = await gate(viewer.id, c.req.param('id'), ctx.tx)
    if (event.creatorId !== viewer.id) throw forbidden('Only the person who made this event can remove people.')
    const member = UUID.test(targetId) ? await Member.get(event.id, targetId, ctx.tx) : null
    if (!member || member.removedAt !== null) throw hidden()
    if (targetId === event.creatorId) throw bad("The person who made this event can't be removed.")
    await member.remove(at, ctx.tx)
    await ctx.log({ eventId: event.id, actorId: viewer.id, kind: 'member_removed', details: { personId: targetId } })
    ctx.signal({ kind: 'members_changed', eventId: event.id, actorId: viewer.id, idea: null })
  }, { now: at })
  return c.json({ ok: true })
})
