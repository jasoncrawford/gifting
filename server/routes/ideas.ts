import { Hono } from 'hono'
import { requireViewer } from '../auth/session.js'
import { now } from '../clock.js'
import type { Db } from '../db.js'
import { HttpError, NOT_FOUND_BODY, notFound, readJson } from '../http.js'
import { mutate } from '../mutate.js'
import { Event } from '../models/event.js'
import { Idea, type MoveList, type Neighbors } from '../models/idea.js'
import { Member } from '../models/member.js'
import { Occurrence } from '../models/occurrence.js'
import { Person } from '../models/person.js'
import { Subscription } from '../models/subscription.js'
import { canRename, canReorderGroup } from '../policy/visibility.js'

export const ideaRoutes = new Hono()

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TITLE_MAX = 200

const hidden = () => new HttpError(404, NOT_FOUND_BODY)
const bad = (error: string) => new HttpError(400, { error })

// Line breaks and other control characters become single spaces.
function parseTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim() : ''
  if (!title) throw bad('Enter a title.')
  if (title.length > TITLE_MAX) throw bad(`Keep the title to ${TITLE_MAX} characters or fewer.`)
  return title
}

// The occurrence's event must be live and the viewer a current participant of it. Everyone else,
// and every unknown id, gets the standard 404. Routes call this before reading the request body.
async function occurrenceGate(viewerId: string, occurrenceId: string, db?: Db) {
  if (!UUID.test(occurrenceId)) throw hidden()
  const occurrence = await Occurrence.get(occurrenceId, db)
  const event = occurrence ? await Event.getLive(occurrence.eventId, db) : null
  const member = event ? await Member.get(event.id, viewerId, db) : null
  if (!occurrence || !event || !member?.isParticipant) throw hidden()
  return { occurrence, event }
}

ideaRoutes.get('/occurrences/:id/view', async (c) => {
  const viewer = await requireViewer(c)
  const occurrenceId = c.req.param('id')
  try {
    await occurrenceGate(viewer.id, occurrenceId)
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return notFound(c)
    throw err
  }
  return c.json(await Idea.eventView(viewer, occurrenceId))
})

ideaRoutes.post('/occurrences/:id/ideas', async (c) => {
  const viewer = await requireViewer(c)
  const occurrenceId = c.req.param('id')
  await occurrenceGate(viewer.id, occurrenceId)
  const body = await readJson(c)
  const at = now()
  const created = await mutate(async (ctx) => {
    const { event } = await occurrenceGate(viewer.id, occurrenceId, ctx.tx)
    // One message for every way a recipient can be wrong, so it says nothing about who exists.
    const notRecipient = () => bad('Pick someone who gets gifts on this event.')
    if (typeof body.recipientId !== 'string' || !UUID.test(body.recipientId)) throw notRecipient()
    const member = await Member.get(event.id, body.recipientId, ctx.tx)
    const recipient = member && member.getsGifts && member.removedAt === null ? await Person.get(member.personId, ctx.tx) : null
    if (!recipient) throw notRecipient()
    const title = parseTitle(body.title)

    const idea = await Idea.create({ occurrenceId, recipient, suggestedBy: viewer.id, title }, at, ctx.tx)
    await Subscription.autoSubscribe(ctx, idea.id, viewer.id)
    await ctx.log({ eventId: event.id, ideaId: idea.id, actorId: viewer.id, kind: 'idea_added', details: { title } })
    const facts = await Member.ideaFacts(event.id, idea, ctx.tx)
    ctx.signal({ kind: 'idea_added', eventId: event.id, ideaId: idea.id, actorId: viewer.id, idea: facts })
    return idea
  }, { now: at })
  return c.json({ id: created.id }, 201)
})

ideaRoutes.patch('/ideas/:id', async (c) => {
  const viewer = await requireViewer(c)
  const id = c.req.param('id')
  if (!(await Idea.visible(viewer, id))) return notFound(c)
  const body = await readJson(c)
  const at = now()
  await mutate(async (ctx) => {
    const found = await Idea.resolve(viewer, id, ctx.tx)
    if (!found) throw hidden()
    if (!canRename(viewer.id, found.facts)) throw new HttpError(403, { error: "You can't rename this idea." })
    const title = parseTitle(body.title)
    if (title === found.idea.title) return
    await found.idea.rename(title, at, ctx.tx)
    await ctx.log({ eventId: found.idea.eventId, ideaId: id, actorId: viewer.id, kind: 'renamed', details: { title } })
    ctx.signal({ kind: 'renamed', eventId: found.idea.eventId, ideaId: id, actorId: viewer.id, idea: found.facts })
  }, { now: at })
  return c.json({ ok: true })
})

ideaRoutes.post('/ideas/:id/move', async (c) => {
  const viewer = await requireViewer(c)
  const id = c.req.param('id')
  if (!(await Idea.visible(viewer, id))) return notFound(c)
  const body = await readJson(c)
  const at = now()
  const neighbor = (key: 'beforeId' | 'afterId'): string | undefined => {
    if (body[key] === undefined || body[key] === null) return undefined
    if (typeof body[key] !== 'string') throw bad(`${key} must be an idea id.`)
    return body[key]
  }
  const to: Neighbors = { beforeId: neighbor('beforeId'), afterId: neighbor('afterId') }
  if (to.beforeId === undefined && to.afterId === undefined) throw bad('Say which idea to move it before or after.')
  await mutate(async (ctx) => {
    const found = await Idea.resolve(viewer, id, ctx.tx)
    if (!found) throw hidden()
    // A recipient reorders their own list, privately. Everyone else reorders the group's.
    const list: MoveList = found.access === 'own' ? 'recipient' : 'group'
    if (list === 'group' && !canReorderGroup(viewer.id, found.idea.recipientId)) throw hidden()
    if (!(await found.idea.move(list, to, at, ctx.tx))) {
      // For a recipient, a neighbor that isn't their own idea looks like any unknown id.
      throw list === 'recipient' ? hidden() : bad('Both ideas must be in the same list.')
    }
    ctx.signal({
      kind: list === 'recipient' ? 'recipient_reordered' : 'group_reordered',
      eventId: found.idea.eventId,
      ideaId: id,
      actorId: viewer.id,
      idea: found.facts,
    })
  }, { now: at })
  return c.json({ ok: true })
})
