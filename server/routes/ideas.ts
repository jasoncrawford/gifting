import { Hono, type Context } from 'hono'
import { afterResponse, atLeast } from '../background.js'
import { requireViewer } from '../auth/session.js'
import { now } from '../clock.js'
import type { Db } from '../db.js'
import { HttpError, badRequest, hiddenError, isUuid, notFound, parseClientToken, readJson } from '../http.js'
import { mutate } from '../mutate.js'
import { once } from '../once.js'
import { Event } from '../models/event.js'
import { Idea, TITLE_MAX, type Decision, type DecisionOrder, type MoveList, type Neighbors } from '../models/idea.js'
import { Member } from '../models/member.js'
import { Occurrence } from '../models/occurrence.js'
import { Outbox } from '../models/outbox.js'
import { Person } from '../models/person.js'
import { Subscription } from '../models/subscription.js'
import { canDecide, canDelete, canRename, canReorderGroup, canWithdraw, isOwnIdea } from '../policy/visibility.js'
import { removeObjects } from '../storage.js'

export const ideaRoutes = new Hono()



function parseTitle(value: unknown): string {
  const title = typeof value === 'string' ? Idea.cleanLine(value) : ''
  if (!title) throw badRequest('Enter a title.')
  if ([...title].length > TITLE_MAX) throw badRequest(`Keep the title to ${TITLE_MAX} characters or fewer.`)
  return title
}

// The occurrence's event must be live and the viewer a current participant of it. Everyone else,
// and every unknown id, gets the standard 404. Routes call this before reading the request body.
async function occurrenceGate(viewerId: string, occurrenceId: string, db?: Db) {
  if (!isUuid(occurrenceId)) throw hiddenError()
  const occurrence = await Occurrence.get(occurrenceId, db)
  const event = occurrence ? await Event.getLive(occurrence.eventId, db) : null
  const member = event ? await Member.get(event.id, viewerId, db) : null
  if (!occurrence || !event || !member?.isParticipant) throw hiddenError()
  return { occurrence, event }
}

ideaRoutes.get('/occurrences/:id/view', async (c) => {
  const viewer = await requireViewer(c)
  const result = await Idea.eventView(viewer, c.req.param('id'))
  return result ? c.json(result) : notFound(c)
})

ideaRoutes.get('/ideas/:id', async (c) => {
  const viewer = await requireViewer(c)
  const result = await Idea.visible(viewer, c.req.param('id'))
  return result ? c.json(result) : notFound(c)
})

ideaRoutes.post('/occurrences/:id/ideas', async (c) => {
  const viewer = await requireViewer(c)
  const occurrenceId = c.req.param('id')
  const at = now()
  Occurrence.requireOpen((await occurrenceGate(viewer.id, occurrenceId)).occurrence.date, at)
  const body = await readJson(c)
  const clientToken = parseClientToken(body.clientToken)
  // An idea already added from this draft is given back, and nothing more is made.
  const earlier = async () => {
    if (!clientToken) return null
    const found = await Idea.byToken(viewer.id, clientToken)
    if (found && found.occurrenceId !== occurrenceId) throw badRequest('Something went wrong. Try again.')
    return found
  }
  const { made, repeated } = await once(earlier, () => mutate(async (ctx) => {
    const { event, occurrence } = await occurrenceGate(viewer.id, occurrenceId, ctx.tx)
    Occurrence.requireOpen(occurrence.date, at)
    // One message for every way a recipient can be wrong, so it says nothing about who exists.
    const notRecipient = () => badRequest('Pick someone who gets gifts on this event.')
    if (!isUuid(body.recipientId)) throw notRecipient()
    const member = await Member.get(event.id, body.recipientId, ctx.tx)
    const recipient = member && member.getsGifts && member.removedAt === null ? await Person.get(member.personId, ctx.tx) : null
    if (!recipient) throw notRecipient()
    const title = parseTitle(body.title)

    const recipientLabel = (await Person.labelsOn(event.id, ctx.tx))(recipient)
    const idea = await Idea.create({ occurrenceId, recipient, recipientLabel, suggestedBy: viewer.id, title, clientToken }, at, ctx.tx)
    await Subscription.autoSubscribe(ctx, idea.id, viewer.id)
    await ctx.log({ eventId: event.id, ideaId: idea.id, actorId: viewer.id, kind: 'idea_added', details: { title } })
    const facts = await Member.ideaFacts(event.id, idea, ctx.tx)
    ctx.signal({ kind: 'idea_added', eventId: event.id, ideaId: idea.id, actorId: viewer.id, idea: facts })
    return idea
  }, { now: at }))
  return c.json({ id: made.id }, repeated ? 200 : 201)
})

ideaRoutes.patch('/ideas/:id', async (c) => {
  const viewer = await requireViewer(c)
  const id = c.req.param('id')
  const first = await Idea.resolve(viewer, id)
  if (!first) return notFound(c)
  const at = now()
  Occurrence.requireOpen(first.occurrenceDate, at)
  const body = await readJson(c)
  await mutate(async (ctx) => {
    const found = await Idea.resolve(viewer, id, ctx.tx)
    if (!found) throw hiddenError()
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
  const first = await Idea.resolve(viewer, id)
  if (!first) return notFound(c)
  const at = now()
  Occurrence.requireOpen(first.occurrenceDate, at)
  const body = await readJson(c)
  const neighbor = (key: 'beforeId' | 'afterId'): string | undefined => {
    if (body[key] === undefined || body[key] === null) return undefined
    if (typeof body[key] !== 'string') throw badRequest(`${key} must be an idea id.`)
    return body[key]
  }
  const to: Neighbors = { beforeId: neighbor('beforeId'), afterId: neighbor('afterId') }
  if (to.beforeId === undefined && to.afterId === undefined) throw badRequest('Say which idea to move it before or after.')
  await mutate(async (ctx) => {
    const found = await Idea.resolve(viewer, id, ctx.tx)
    if (!found) throw hiddenError()
    // A recipient reorders their own list, privately. Everyone else reorders the group's.
    const list: MoveList = found.access === 'own' ? 'recipient' : 'group'
    if (list === 'group' && !canReorderGroup(viewer.id, found.idea.recipientId)) throw hiddenError()
    if (!(await found.idea.move(list, to, at, ctx.tx))) {
      // For a recipient, a neighbor that isn't one of their own ideas in this list (another
      // occurrence's included) looks exactly like an unknown id, so a guess confirms nothing.
      throw list === 'recipient' ? hiddenError() : badRequest('Both ideas must be in the same list.')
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

// A recipient acting on their own idea always takes at least this long, so differences in the work
// behind it (who gets mail, whether there were photos) can't show in the response time.
const OWN_ACTION_FLOOR_MS = 200

const DECISIONS: Decision[] = ['considering', 'yes', 'no']

// A page numbers its choices, so the server can ignore an older one arriving after a later one. Optional:
// a request without them always counts.
function orderOf(body: { page?: unknown; seq?: unknown }): DecisionOrder | null {
  if (body.page === undefined && body.seq === undefined) return null
  const { page, seq } = body
  if (!isUuid(page) || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 || seq > 2 ** 31 - 1) {
    throw badRequest('A choice needs both its page and its number.')
  }
  return { page, seq }
}

ideaRoutes.put('/ideas/:id/decision', async (c) => {
  const viewer = await requireViewer(c)
  const id = c.req.param('id')
  const found = await Idea.resolve(viewer, id)
  // A recipient can't decide on anything, their own ideas included. That is the same 404 as a
  // missing idea, and comes before the body is read, so nothing about the request can tell them apart.
  if (!found || !canDecide(viewer.id, found.facts)) return notFound(c)
  const at = now()
  Occurrence.requireOpen(found.occurrenceDate, at)
  const body = await readJson(c)
  const decision = DECISIONS.find((d) => d === body.decision)
  if (!decision) throw badRequest('Choose considering, yes or no.')
  const given = body.giverIds ?? []
  if (!Array.isArray(given) || !given.every(isUuid)) throw badRequest('Givers must be a list of people.')
  const giverIds = [...new Set(given as string[])]
  if (decision !== 'yes' && giverIds.length > 0) throw badRequest('Only a yes can have givers.')
  const order = orderOf(body)
  await mutate(async (ctx) => {
    const current = await Idea.resolve(viewer, id, ctx.tx)
    if (!current || !canDecide(viewer.id, current.facts)) throw hiddenError()
    const valid = await current.idea.validGivers(giverIds, current.facts, ctx.tx)
    if (valid.length !== giverIds.length) throw badRequest('Givers must be people in this event, other than the recipient.')
    const done = await current.idea.decide(decision, giverIds, viewer.id, at, ctx.tx, order)
    if (done === 'gone') throw hiddenError()
    // The page has already sent a later choice: this one is answered as saved, and changes nothing.
    if (done === 'stale') return
    await ctx.log({
      eventId: current.idea.eventId, ideaId: id, actorId: viewer.id, kind: 'decided', details: { decision, giverIds },
    })
    ctx.signal({ kind: 'decided', eventId: current.idea.eventId, ideaId: id, actorId: viewer.id, idea: current.facts })
  }, { now: at })
  return c.json({ ok: true })
})

// Toggling an idea back and forth must not become a way to send someone unlimited mail.
const CHANGE_OF_MIND_PER_HOUR = 5
const CHANGE_OF_MIND_WINDOW_MS = 3_600_000

// Withdrawing and restoring are the same act in two directions.
function changeOfMind(restored: boolean) {
  return async (c: Context) => {
    const viewer = await requireViewer(c)
    const id = c.req.param('id') ?? ''
    const first = await Idea.resolve(viewer, id)
    if (!first) return notFound(c)
    const at = now()
    Occurrence.requireOpen(first.occurrenceDate, at)
    const run = () => mutate(async (ctx) => {
      const found = await Idea.resolve(viewer, id, ctx.tx)
      if (!found) throw hiddenError()
      if (!canWithdraw(viewer.id, found.facts)) throw new HttpError(403, { error: "Only the person this gift is for can do that." })
      if (!(await found.idea.setWithdrawn(!restored, at, ctx.tx))) return
      const eventId = found.idea.eventId
      const activityId = await ctx.log({
        eventId, ideaId: id, actorId: viewer.id, kind: restored ? 'restored' : 'withdrawn',
      })
      // Past the limit a person just gets no mail for this change; the next digest reports it. The
      // recipient's answer is the same either way, so it says nothing about who was mailed.
      const audience = (await found.idea.noticeAudience([viewer.id], ctx.tx)).map((p) => p.id)
      const recent = await Outbox.changeOfMindCounts(id, audience, new Date(at.getTime() - CHANGE_OF_MIND_WINDOW_MS), ctx.tx)
      await ctx.queueEmails(
        audience
          .filter((personId) => (recent.get(personId) ?? 0) < CHANGE_OF_MIND_PER_HOUR)
          .map((personId) => ({
            personId,
            kind: 'change_of_mind' as const,
            dedupeKey: `change_of_mind:${activityId}:${personId}`,
            payload: { ideaId: id, activityId, restored },
          })),
        { sendNow: true },
      )
      ctx.signal({ kind: 'withdrawn', eventId, ideaId: id, actorId: viewer.id, idea: found.facts })
    }, { now: at })
    // Only the recipient's own ideas get the floor; anyone else already knows how many people it reaches.
    await (first.access === 'own' ? atLeast(OWN_ACTION_FLOOR_MS, run) : run())
    return c.json({ ok: true })
  }
}
ideaRoutes.post('/ideas/:id/withdraw', changeOfMind(false))
ideaRoutes.post('/ideas/:id/restore', changeOfMind(true))

ideaRoutes.delete('/ideas/:id', async (c) => {
  const viewer = await requireViewer(c)
  const id = c.req.param('id')
  const first = await Idea.resolve(viewer, id)
  if (!first) return notFound(c)
  const at = now()
  Occurrence.requireOpen(first.occurrenceDate, at)
  const run = () => mutate(async (ctx) => {
    const found = await Idea.resolve(viewer, id, ctx.tx)
    if (!found) throw hiddenError()
    const event = await Event.getLive(found.idea.eventId, ctx.tx)
    if (!event || !canDelete(viewer.id, found.facts, event.creatorId)) {
      throw new HttpError(403, { error: "You can't delete this idea." })
    }
    // Everything the log, mail and signals need goes out of reach with the row, so take it first.
    const { idea, facts } = found
    const givers = await idea.validGivers(await idea.giverIds(ctx.tx), facts, ctx.tx)
    const paths = await idea.photoPaths(ctx.tx)
    if (!(await idea.remove(ctx.tx))) throw hiddenError()
    // The log row can't point at the idea it describes, so it carries what a digest needs to filter
    // it, and not the title: a deleted idea is removed completely.
    await ctx.log({
      eventId: idea.eventId, actorId: viewer.id, kind: 'deleted',
      details: { recipientId: idea.recipientId, suggestedBy: idea.suggestedBy },
    })
    await ctx.queueEmails(
      givers.filter((g) => g !== viewer.id).map((personId) => ({
        personId,
        kind: 'deleted_gift' as const,
        dedupeKey: `deleted_gift:${id}:${personId}`,
        payload: { title: idea.title, recipientId: idea.recipientId, eventId: idea.eventId, own: isOwnIdea(facts) },
      })),
      { sendNow: true },
    )
    ctx.signal({ kind: 'deleted', eventId: idea.eventId, ideaId: id, actorId: viewer.id, idea: facts })
    return paths
  }, { now: at })
  const photos = await (first.access === 'own' ? atLeast(OWN_ACTION_FLOOR_MS, run) : run())
  // After commit, so a rolled-back delete never loses a photo, and off the response, so photo
  // count can't show in its timing. A failure is only logged.
  afterResponse(removeObjects('comment-images', photos))
  return c.json({ ok: true })
})
