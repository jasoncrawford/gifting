import { Hono } from 'hono'
import { avatarUpload, parseAvatarPath } from '../avatars.js'
import { requireViewer } from '../auth/session.js'
import { isDate, occursOn, parseDate, parseRecurrence, today, type Recurrence } from '../../shared/calendar/dates.js'
import { OCCASIONS, occasionFor, upcomingDate } from '../../shared/calendar/occasions.js'
import { now } from '../clock.js'
import { HttpError, badRequest, hiddenError, isUuid, parseClientToken, parseEmail, readJson } from '../http.js'
import { mutate, type MutationCtx } from '../mutate.js'
import { once } from '../once.js'
import { Event } from '../models/event.js'
import { Member } from '../models/member.js'
import { Occurrence } from '../models/occurrence.js'
import { Outbox } from '../models/outbox.js'
import { parseShortName, Person, personRef } from '../models/person.js'
import { RateLimit } from '../models/rate-limit.js'
import { service } from '../supabase.js'

export const eventRoutes = new Hono()

const INVITES_PER_DAY = 50
const MAX_PEOPLE = 100
const KINDS = [...OCCASIONS.map((o) => o.kind), 'birthday', 'anniversary', 'other_annual', 'one_time']
const DATED_KINDS = ['birthday', 'anniversary', 'other_annual', 'one_time']

const forbidden = (error: string) => new HttpError(403, { error })

type Toggles = { getsGifts: boolean; participates: boolean }

// The viewer must be a current participant of a live event. Everyone else, including a
// recipient who doesn't participate and someone who was removed, gets the standard 404.
// Routes call this before they look at the request body, so a bad body can't tell a
// non-member from a member.
async function gate(viewerId: string, eventId: string, tx?: MutationCtx['tx']) {
  if (!isUuid(eventId)) throw hiddenError()
  const event = await Event.getLive(eventId, tx)
  const member = event ? await Member.get(eventId, viewerId, tx) : null
  if (!event || !member?.isParticipant) throw hiddenError()
  return { event, member }
}

function flag(body: Record<string, unknown>, key: string): boolean | undefined {
  if (!(key in body) || body[key] === undefined) return undefined
  if (typeof body[key] !== 'boolean') throw badRequest(`${key} must be true or false.`)
  return body[key]
}

function parseTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.trim() : ''
  if (!title || title.length > 100) throw badRequest('Enter a title.')
  return title
}

// A new entry for the people list: a contact by id, or a name with an optional email.
// A contact may come with an address, for someone who has none yet.
type Entry = { personId: string; email: string | null; toggles: Toggles | null } | { name: string; email: string | null; toggles: Toggles }

// A bad address is the creator's to fix, so the message says whose it is.
function parseEntryEmail(value: unknown, name: string): string {
  try {
    return parseEmail(value)
  } catch {
    throw badRequest(`The email address for ${name} isn't valid.`)
  }
}

const isBlank = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '')

function parseEntry(raw: unknown): Entry {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw badRequest('Each person needs a name or an id.')
  const body = raw as Record<string, unknown>
  const getsGifts = flag(body, 'getsGifts')
  const participates = flag(body, 'participates')
  if (typeof body.personId === 'string') {
    if (!isUuid(body.personId)) throw hiddenError()
    return {
      personId: body.personId,
      email: isBlank(body.email) ? null : (body.email as string),
      toggles: getsGifts === undefined && participates === undefined
        ? null
        : { getsGifts: getsGifts ?? false, participates: participates ?? false },
    }
  }
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 100) throw badRequest('Enter a name.')
  return { name, email: isBlank(body.email) ? null : parseEntryEmail(body.email, name), toggles: { getsGifts: getsGifts ?? false, participates: participates ?? false } }
}

// Naming a contact twice means naming them once, with both entries' details. Resolving them apart would
// fail, since an address on one entry can merge that person away before the other is reached. Two
// different addresses can't both be right, so that is refused rather than one being dropped.
function oneEntryPerContact(entries: Entry[]): Entry[] {
  const byContact = new Map<string, Extract<Entry, { personId: string }>>()
  const result: Entry[] = []
  const on = (toggles: Toggles | null): Toggles => toggles ?? { getsGifts: false, participates: true }
  for (const entry of entries) {
    if (!('personId' in entry)) {
      result.push(entry)
      continue
    }
    const have = byContact.get(entry.personId)
    if (!have) {
      const copy = { ...entry }
      byContact.set(entry.personId, copy)
      result.push(copy)
      continue
    }
    if (have.email !== null && entry.email !== null && String(have.email).trim().toLowerCase() !== String(entry.email).trim().toLowerCase()) {
      throw badRequest('The same person is listed with two different email addresses. Keep the right one.')
    }
    have.email ??= entry.email
    if (have.toggles !== null || entry.toggles !== null) {
      const [a, b] = [on(have.toggles), on(entry.toggles)]
      have.toggles = { getsGifts: a.getsGifts || b.getsGifts, participates: a.participates || b.participates }
    }
  }
  return result
}

// Whether handling the entry could send an invitation or look an address up.
function mayCharge(entry: Entry): boolean {
  if ('personId' in entry) return entry.email !== null || (entry.toggles?.participates ?? true)
  return entry.email !== null || entry.toggles.participates
}

// Turns an entry into a person. A name with an address that already belongs to someone
// gives that person, with their own name: the response never says whether they have an account.
// A contact by id is accepted only for people the viewer shares an event with, or, when adding to
// an event, people removed from that same event.
async function resolve(
  entry: Entry,
  viewer: Person,
  tx: MutationCtx['tx'],
  at: Date,
  eventId?: string,
): Promise<{ person: Person; submittedAddress: boolean } & Toggles> {
  let person: Person
  let toggles: Toggles
  let submittedAddress = false
  if ('personId' in entry) {
    let known = entry.personId === viewer.id || (await Person.isContactOf(viewer.id, entry.personId, tx))
    if (!known && eventId) known = (await Member.get(eventId, entry.personId, tx))?.removedAt != null
    const found = known ? await Person.get(entry.personId, tx) : null
    if (!found || found.isDeleted) throw hiddenError()
    person = found
    toggles = entry.toggles ?? { getsGifts: false, participates: true }
    if (entry.email !== null) {
      // Giving someone an address works as it does when adding one to a member: an address that
      // belongs to someone makes them that person, and the existing name is shown.
      const email = parseEntryEmail(entry.email, person.name)
      if (person.email !== null) throw badRequest(`${person.name} already has an email address.`)
      if (person.hasSignedIn) throw forbidden('This person has already signed in.')
      submittedAddress = true
      const holder = await Person.findByEmail(email, tx)
      if (holder) {
        await person.mergeInto(holder, at, tx)
        person = holder
      } else {
        await person.correctEmail(email, at, tx)
        person = (await Person.get(person.id, tx))!
      }
    }
  } else {
    toggles = entry.toggles
    if (!toggles.getsGifts && !toggles.participates) throw badRequest('Turn on gets gifts or participates.')
    if (!entry.email && toggles.participates) throw badRequest('Someone who takes part needs an email address.')
    submittedAddress = entry.email !== null
    person = entry.email ? await Person.ensure({ name: entry.name, email: entry.email }, tx) : await Person.createGiftsOnly(entry.name, tx)
  }
  if (!toggles.getsGifts && !toggles.participates) throw badRequest('Turn on gets gifts or participates.')
  if (toggles.participates && !person.email) throw badRequest('Someone who takes part needs an email address.')
  return { person, submittedAddress, ...toggles }
}

async function emailConfirmed(viewer: Person): Promise<boolean> {
  if (!viewer.authUserId) return false
  const { data, error } = await service.auth.admin.getUserById(viewer.authUserId)
  if (error) throw new Error(`Looking up the signed-in user failed: ${error.message}`)
  return !!data.user?.email_confirmed_at
}

// Submitting an email address looks someone up, and an invitation mails them, so both need a
// viewer with a confirmed email and spend the daily limit: one count for each person, however
// many ways they were named. Adding someone by name alone costs nothing. `confirmed` is looked up
// before the transaction, so a failure there is an error, not a refusal. The count is taken inside
// the transaction, so a refused request leaves nothing behind.
function limiter(viewer: Person, ctx: MutationCtx, confirmed: boolean) {
  const counted = new Set<string>()
  const charge = async (person: Person) => {
    if (person.id === viewer.id || counted.has(person.id)) return
    if (!confirmed) throw forbidden('Confirm your email address before inviting people.')
    if (!(await RateLimit.hit(`invite:${viewer.id}`, INVITES_PER_DAY, 86400, ctx.now, ctx.tx))) {
      throw new HttpError(429, { error: 'You can invite up to 50 people a day. Try again tomorrow.' })
    }
    counted.add(person.id)
  }
  const invite = async (eventId: string, person: Person) => {
    if (person.id === viewer.id) return
    const dedupeKey = `invitation:${eventId}:${person.id}`
    // An invitation that will never send doesn't count as having been invited.
    await Outbox.removeDead(dedupeKey, ctx.tx)
    // Already invited to this event: no new mail, so no new count.
    if ((await ctx.tx`select 1 from email_outbox where dedupe_key = ${dedupeKey}`).length > 0) return
    await charge(person)
    await ctx.queueEmail({
      personId: person.id,
      kind: 'invitation',
      dedupeKey,
      payload: { eventId, personId: person.id, inviterId: viewer.id },
      sendNow: true,
    })
  }
  // After a bounced address is corrected, the earlier invitation is gone with the old address. The
  // key carries the new address, so entering the same one again sends nothing more. Only this event.
  const reinvite = async (eventId: string, person: Person) => {
    if (person.id === viewer.id || !person.email) return
    const dedupeKey = `invitation:${eventId}:${person.id}:${person.email.toLowerCase()}`
    await Outbox.removeDead(dedupeKey, ctx.tx)
    if ((await ctx.tx`select 1 from email_outbox where dedupe_key = ${dedupeKey}`).length > 0) return
    await charge(person)
    await ctx.queueEmail({
      personId: person.id,
      kind: 'invitation',
      dedupeKey,
      payload: { eventId, personId: person.id, inviterId: viewer.id },
      sendNow: true,
    })
  }
  return { charge, invite, reinvite }
}

// Why the viewer may not set this person's photo through the event, or null if they may. Your own
// is changed in account settings; one the person has chosen is theirs.
function photoRefusal(viewerId: string, person: Person): string | null {
  if (person.id === viewerId) return 'Change your own photo in your account settings.'
  if (person.photoChosenAt !== null) return "They've chosen their own photo."
  return null
}

function memberView(event: Event, member: Member, person: Person) {
  return {
    person: personRef(person),
    getsGifts: member.getsGifts,
    participates: member.participates,
    isCreator: person.id === event.creatorId,
    // Until someone signs in, anyone taking part can correct their name. After that, only they
    // change it, in their account settings.
    canCorrectName: !person.hasSignedIn,
    // Anyone taking part can set a photo until the person has chosen their own (or chosen none).
    canSetPhoto: person.photoChosenAt === null,
    // Only a bounce is shown to others. A person who complained is not announced as bouncing, and
    // mail to them simply stops.
    emailProblem: person.emailStatus === 'bounced',
    // Anyone on the event can fix the address of someone who has never signed in. A signed-in person
    // fixes their own in account settings.
    canCorrectEmail: person.emailStatus === 'bounced' && !person.hasSignedIn,
    emailKnown: person.email !== null,
  }
}

function parseNewEvent(body: Record<string, unknown>, at: Date) {
  const kind = typeof body.kind === 'string' ? body.kind : ''
  if (!KINDS.includes(kind)) throw badRequest('Pick an occasion.')
  const known = occasionFor(kind)
  const title = known && body.title === undefined ? known.title : parseTitle(body.title)
  const day = today(at)
  if (known) return { kind, title, recurrence: known.recurrence, date: upcomingDate(known.recurrence, day) }

  if (!DATED_KINDS.includes(kind)) throw badRequest('Pick an occasion.')
  if (!isDate(body.date)) throw badRequest('Pick a date.')
  const date = body.date
  const noRepeat = (): never => {
    throw badRequest("Pick a date that hasn't passed.")
  }
  // A one-time event ignores any repeat rule sent with it.
  let recurrence: Recurrence = { type: 'none' }
  if (kind !== 'one_time') {
    const p = parseDate(date)!
    const given = body.recurrence === undefined ? { type: 'fixed' as const, month: p.m, day: p.d } : parseRecurrence(body.recurrence)
    if (!given) throw badRequest('That repeat rule is not valid.')
    if (given.type !== 'none' && !occursOn(given, date)) throw badRequest('That repeat rule does not fall on the date you picked.')
    recurrence = given
  }
  if (date >= day) return { kind, title, recurrence, date }
  // A repeating event whose date has passed this year starts at its next one.
  if (recurrence.type === 'none') return noRepeat()
  return { kind, title, recurrence, date: upcomingDate(recurrence, day) }
}

eventRoutes.get('/', async (c) => {
  const viewer = await requireViewer(c)
  const scope = c.req.query('scope') ?? 'upcoming'
  if (scope !== 'upcoming' && scope !== 'past') throw badRequest('scope must be upcoming or past.')
  const rows = await Event.listFor(viewer.id, scope, today(now()))
  const images = await Event.birthdayImages(rows.map((r) => r.id))
  return c.json({
    events: rows.map((r) => ({
      id: r.id, title: r.title, kind: r.kind, image: images.get(r.id) ?? r.image, date: r.date, occurrenceId: r.occurrenceId, digestOn: r.digestOn,
    })),
  })
})

eventRoutes.post('/', async (c) => {
  const viewer = await requireViewer(c)
  const body = await readJson(c)
  const at = now()
  const spec = parseNewEvent(body, at)
  const raw = body.people ?? []
  if (!Array.isArray(raw) || raw.length > MAX_PEOPLE) throw badRequest(`Add up to ${MAX_PEOPLE} people.`)
  const entries = oneEntryPerContact(raw.map(parseEntry))
  const clientToken = parseClientToken(body.clientToken)
  // An event already made from this draft is given back, with no second event or invitation.
  const earlier = async () => {
    const found = clientToken ? await Event.byToken(viewer.id, clientToken) : null
    if (!found) return null
    // Every event is made with an occurrence.
    const occurrence = Occurrence.current(await Occurrence.forEvent(found.id), today(at))!
    return { id: found.id, occurrenceId: occurrence.id }
  }
  const make = async () => {
    const confirmed = entries.some(mayCharge) ? await emailConfirmed(viewer) : false
    return mutate(async (ctx) => {
      const event = await Event.create(
        { creatorId: viewer.id, title: spec.title, kind: spec.kind, recurrence: spec.recurrence, clientToken },
        ctx.tx,
      )
      const occurrence = await Occurrence.create(event.id, spec.date, ctx.tx)
      const limit = limiter(viewer, ctx, confirmed)

      // One row for each person, however many times they were listed. The creator always participates.
      const wanted = new Map<string, { person: Person } & Toggles>([
        [viewer.id, { person: viewer, getsGifts: false, participates: true }],
      ])
      for (const entry of entries) {
        const r = await resolve(entry, viewer, ctx.tx, ctx.now)
        if (r.submittedAddress) await limit.charge(r.person)
        const have = wanted.get(r.person.id)
        wanted.set(r.person.id, have
          ? { person: have.person, getsGifts: have.getsGifts || r.getsGifts, participates: have.participates || r.participates }
          : r)
      }
      for (const { person, getsGifts, participates } of wanted.values()) {
        await Member.join(event.id, person.id, { getsGifts, participates }, ctx.now, ctx.tx)
        if (participates) await limit.invite(event.id, person)
      }
      await ctx.log({ eventId: event.id, actorId: viewer.id, kind: 'event_created', details: { kind: spec.kind } })
      ctx.signal({ kind: 'members_changed', eventId: event.id, actorId: viewer.id, idea: null })
      return { id: event.id, occurrenceId: occurrence.id }
    }, { now: at })
  }
  const { made, repeated } = await once(earlier, make)
  return c.json(made, repeated ? 200 : 201)
})

eventRoutes.get('/:id', async (c) => {
  const viewer = await requireViewer(c)
  const { event, member } = await gate(viewer.id, c.req.param('id'))
  const at = now()
  const occurrences = await Occurrence.forEvent(event.id)
  const current = Occurrence.current(occurrences, today(at))
  const all = await Member.forEvent(event.id)
  const members = all.filter((m) => m.removedAt === null)
  const removed = all.filter((m) => m.removedAt !== null)
  const people = new Map((await Person.getMany(all.map((m) => m.personId))).map((p) => [p.id, p]))
  return c.json({
    id: event.id,
    title: event.title,
    kind: event.kind,
    image: (await Event.birthdayImages([event.id])).get(event.id) ?? event.image,
    recurrence: event.recurrence,
    occurrenceId: current?.id ?? null,
    date: current?.date ?? null,
    // Once every occurrence has passed, the last is still the current one, but it can't be changed.
    isPast: current ? current.date < today(at) : false,
    pastOccurrences: occurrences
      .filter((o) => o.id !== current?.id && o.date < today(at))
      .map((o) => ({ id: o.id, date: o.date, isPast: true })),
    viewerIsCreator: viewer.id === event.creatorId,
    viewerDigestOn: member.digestOn,
    members: members.map((m) => memberView(event, m, people.get(m.personId)!)),
    // Offered so a participant can bring someone back by id, as they may have no email to type.
    removedMembers: removed
      .filter((m) => !people.get(m.personId)!.isDeleted)
      .map((m) => ({ person: personRef(people.get(m.personId)!), getsGifts: m.getsGifts, participates: m.participates })),
  })
})

eventRoutes.patch('/:id', async (c) => {
  const viewer = await requireViewer(c)
  const eventId = c.req.param('id')
  await gate(viewer.id, eventId)
  const body = await readJson(c)
  const at = now()
  const day = today(at)
  const title = 'title' in body ? parseTitle(body.title) : undefined
  const date = 'date' in body ? body.date : undefined
  if (date !== undefined && !isDate(date)) throw badRequest('Pick a date.')
  let recurrence: Recurrence | undefined
  if ('recurrence' in body) {
    const parsed = parseRecurrence(body.recurrence)
    if (!parsed) throw badRequest('That repeat rule is not valid.')
    recurrence = parsed
  }

  await mutate(async (ctx) => {
    const { event } = await gate(viewer.id, eventId, ctx.tx)
    const current = Occurrence.current(await Occurrence.forEvent(event.id, ctx.tx), day)
    const newDate = typeof date === 'string' && date !== current?.date ? date : undefined
    const changed =
      (title !== undefined && title !== event.title) ||
      (recurrence !== undefined && JSON.stringify(recurrence) !== JSON.stringify(event.recurrence)) ||
      newDate !== undefined
    if (!changed) return

    // Any participant edits an event, but only its creator can stop it repeating.
    const stops = recurrence?.type === 'none' && (event.recurrence as Recurrence).type !== 'none'
    if (stops && event.creatorId !== viewer.id) throw forbidden('Only the person who made this event can stop it repeating.')
    if (newDate !== undefined) {
      if (newDate < day) throw badRequest("Pick a date that hasn't passed.")
      if (current && current.date < day) throw badRequest('This occurrence has already passed, so its date is fixed.')
    }
    await event.update({ title, recurrence }, at, ctx.tx)
    if (current && newDate !== undefined) {
      try {
        // A savepoint, so the clash doesn't abort the whole transaction before we answer.
        await ctx.tx.savepoint((sp) => current.setDate(newDate, at, sp))
      } catch (err) {
        if (err instanceof Error && 'code' in err && err.code === '23505') {
          throw new HttpError(409, { error: 'This event already has an occurrence on that date.' })
        }
        throw err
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
  const eventId = c.req.param('id')
  await gate(viewer.id, eventId)
  const entry = parseEntry(await readJson(c))
  const confirmed = mayCharge(entry) ? await emailConfirmed(viewer) : false
  const at = now()
  const view = await mutate(async (ctx) => {
    const { event } = await gate(viewer.id, eventId, ctx.tx)
    const limit = limiter(viewer, ctx, confirmed)
    const { person, getsGifts, participates, submittedAddress } = await resolve(entry, viewer, ctx.tx, at, event.id)
    if (submittedAddress) await limit.charge(person)
    const member = await Member.join(event.id, person.id, { getsGifts, participates }, at, ctx.tx)
    if (!member) throw new HttpError(409, { error: `${person.name} is already on this event.` })
    if (participates) await limit.invite(event.id, person)
    await ctx.log({ eventId: event.id, actorId: viewer.id, kind: 'member_added', details: { personId: person.id } })
    ctx.signal({ kind: 'members_changed', eventId: event.id, actorId: viewer.id, idea: null })
    return memberView(event, member, person)
  }, { now: at })
  return c.json({ member: view }, 201)
})

eventRoutes.patch('/:id/members/:personId', async (c) => {
  const viewer = await requireViewer(c)
  const eventId = c.req.param('id')
  await gate(viewer.id, eventId)
  const body = await readJson(c)
  const at = now()
  const targetId = c.req.param('personId')
  const getsGifts = flag(body, 'getsGifts')
  const participates = flag(body, 'participates')
  const digestOn = flag(body, 'digestOn')
  const name = 'name' in body ? (typeof body.name === 'string' ? body.name.trim() : '') : undefined
  if (name !== undefined && (!name || name.length > 100)) throw badRequest('Enter a name.')
  const shortName = 'shortName' in body ? body.shortName : undefined
  const email = 'email' in body ? parseEmail(body.email) : undefined
  // A non-id target is refused as hidden below; the path check needs a real id.
  const photoPath = 'photoPath' in body && isUuid(targetId) ? await parseAvatarPath(targetId, body.photoPath) : undefined
  const confirmed = email !== undefined || participates === true ? await emailConfirmed(viewer) : false

  const result = await mutate(async (ctx) => {
    const { event } = await gate(viewer.id, eventId, ctx.tx)
    const limit = limiter(viewer, ctx, confirmed)
    const isViewer = targetId === viewer.id
    const isCreator = event.creatorId === viewer.id
    if (!isUuid(targetId)) throw hiddenError()
    let member = await Member.get(event.id, targetId, ctx.tx)
    let person = member && member.removedAt === null ? await Person.get(targetId, ctx.tx) : null
    if (!member || !person) throw hiddenError()
    // Digest changes are private to the person and stay out of the activity log and signals.
    let changed = false

    if (digestOn !== undefined) {
      if (!isViewer) throw forbidden('You can only change your own digest.')
      if (digestOn !== member.digestOn) await member.update({ digestOn }, at, ctx.tx)
    }

    if (name !== undefined && name !== person.name) {
      if (person.hasSignedIn) throw forbidden('Only they can change their name, in their account settings.')
      await person.update({ name }, at, ctx.tx)
      person = (await Person.get(person.id, ctx.tx))!
      changed = true
    }

    if (shortName !== undefined) {
      const goesBy = parseShortName(shortName, person.name)
      if (goesBy !== person.goesBy) {
        if (person.hasSignedIn) throw forbidden('Only they can change what they go by, in their account settings.')
        await person.update({ goesBy }, at, ctx.tx)
        person = (await Person.get(person.id, ctx.tx))!
        changed = true
      }
    }

    if (photoPath !== undefined) {
      // Locked, so the person cannot choose their own photo between this check and the write.
      person = (await Person.get(person.id, ctx.tx, true))!
      const refusal = photoRefusal(viewer.id, person)
      if (refusal) throw forbidden(refusal)
      if (photoPath !== person.photoPath) {
        await person.update({ photoPath }, at, ctx.tx)
        person = (await Person.get(person.id, ctx.tx))!
        changed = true
        // Told once, ever: the key stays after the photo is removed and put back. Someone who has
        // never signed in has no account to change it in, and finds it when they do.
        if (photoPath !== null && person.hasSignedIn) {
          await ctx.queueEmail({
            personId: person.id,
            kind: 'photo_added',
            dedupeKey: `photo_added:${person.id}`,
            payload: { uploaderId: viewer.id },
            sendNow: true,
          })
        }
      }
    }

    if (email !== undefined) {
      // An address is added where there is none, or corrected where it bounced.
      if (person.email !== null && person.emailStatus !== 'bounced') throw badRequest('This person already has an email address.')
      if (person.hasSignedIn) throw forbidden('This person has already signed in.')
      const found = await Person.findByEmail(email, ctx.tx)
      // Giving back the same address is a correction too (the mailbox may have been full): not a merge.
      const holder = found?.id === person.id ? null : found
      await limit.charge(holder ?? person)
      const corrected = person.email !== null
      if (holder) {
        // The address has an account (or a person): the two become one, and the existing name is shown.
        // Someone already taking part here knows about the event; anyone else now in it needs telling.
        const before = await Member.get(event.id, holder.id, ctx.tx)
        await person.mergeInto(holder, at, ctx.tx)
        person = holder
        const merged = (await Member.get(event.id, person.id, ctx.tx))!
        if (corrected && merged.participates && !before?.isParticipant) await limit.invite(event.id, person)
      } else {
        await person.correctEmail(email, at, ctx.tx)
        person = (await Person.get(person.id, ctx.tx))!
        const current = (await Member.get(event.id, person.id, ctx.tx))!
        if (corrected && current.participates) await limit.reinvite(event.id, person)
      }
      member = (await Member.get(event.id, person.id, ctx.tx))!
      changed = true
    }

    const nextGets = getsGifts ?? member.getsGifts
    const nextParticipates = participates ?? member.participates
    const turnsOff = member.participates && !nextParticipates
    const turnsOn = !member.participates && nextParticipates
    if (turnsOff && !isViewer && !isCreator) throw forbidden("Only the person who made this event can turn off someone else's participation.")
    if (turnsOn && !person.email) throw badRequest('Someone who takes part needs an email address.')

    const leaving = !nextGets && !nextParticipates
    // Nobody else's last toggle can go; removing someone is the creator's separate action.
    if (leaving && !(turnsOff && isViewer)) throw badRequest('Keep gets gifts or participates on. To take someone off the event, remove them.')
    // The creator stepping back hands the event to whoever has been taking part longest.
    if (turnsOff && person.id === event.creatorId) {
      const heir = await Member.heir(event.id, person.id, ctx.tx)
      if (!heir) throw badRequest("You're the only one taking part. Delete the event instead.")
      await event.setCreator(heir, at, ctx.tx)
    }

    if (leaving) {
      await member.remove(at, ctx.tx)
      await ctx.log({ eventId: event.id, actorId: viewer.id, kind: 'member_left', details: { personId: person.id } })
      ctx.signal({ kind: 'members_changed', eventId: event.id, actorId: viewer.id, idea: null })
      return null
    }

    if (nextGets !== member.getsGifts || nextParticipates !== member.participates) {
      await member.update({ getsGifts: nextGets, participates: nextParticipates }, at, ctx.tx)
      if (turnsOn) await limit.invite(event.id, person)
      changed = true
    }
    if (changed) {
      await ctx.log({ eventId: event.id, actorId: viewer.id, kind: 'member_changed', details: { personId: person.id } })
      ctx.signal({ kind: 'members_changed', eventId: event.id, actorId: viewer.id, idea: null })
    }
    return memberView((await Event.get(event.id, ctx.tx))!, (await Member.get(event.id, person.id, ctx.tx))!, person)
  }, { now: at })
  return c.json(result ? { member: result } : { left: true })
})

// A signed address to upload a photo of someone on the event who has never signed in. Saving it is
// a PATCH of the member with the returned path.
eventRoutes.post('/:id/members/:personId/photo', async (c) => {
  const viewer = await requireViewer(c)
  const { event } = await gate(viewer.id, c.req.param('id'))
  const targetId = c.req.param('personId')
  const member = isUuid(targetId) ? await Member.get(event.id, targetId) : null
  const person = member && member.removedAt === null ? await Person.get(targetId) : null
  if (!person) throw hiddenError()
  const refusal = photoRefusal(viewer.id, person)
  if (refusal) throw forbidden(refusal)
  const body = await readJson(c)
  return c.json(await avatarUpload(viewer.id, person.id, body.contentType))
})

eventRoutes.delete('/:id/members/:personId', async (c) => {
  const viewer = await requireViewer(c)
  const at = now()
  const targetId = c.req.param('personId')
  await mutate(async (ctx) => {
    const { event } = await gate(viewer.id, c.req.param('id'), ctx.tx)
    if (event.creatorId !== viewer.id) throw forbidden('Only the person who made this event can remove people.')
    const member = isUuid(targetId) ? await Member.get(event.id, targetId, ctx.tx) : null
    if (!member || member.removedAt !== null) throw hiddenError()
    if (targetId === event.creatorId) throw badRequest("You can't remove yourself. Stop taking part to hand the event over.")
    await member.remove(at, ctx.tx)
    await ctx.log({ eventId: event.id, actorId: viewer.id, kind: 'member_removed', details: { personId: targetId } })
    ctx.signal({ kind: 'members_changed', eventId: event.id, actorId: viewer.id, idea: null })
  }, { now: at })
  return c.json({ ok: true })
})
