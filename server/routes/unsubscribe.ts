import { Hono } from 'hono'
import { now } from '../clock.js'
import { verifyUnsubscribeToken, type UnsubscribeClaim } from '../email/unsubscribe.js'
import { notFound } from '../http.js'
import { mutate } from '../mutate.js'
import { Event } from '../models/event.js'
import { Idea } from '../models/idea.js'
import { Member } from '../models/member.js'
import { Person } from '../models/person.js'
import { Subscription } from '../models/subscription.js'

export const unsubscribeRoutes = new Hono()

// A link carries no sign-in. Its signature is the whole authority, so these routes read no session.
// Whether a person, idea or event still exists is never told apart: the answers are the same bytes.

// What opening the link would change, in words the page can use. A title appears only if the person
// could read that idea or event today; otherwise the page uses general wording.
unsubscribeRoutes.get('/', async (c) => {
  const claim = verifyUnsubscribeToken(c.req.query('t'))
  if (!claim) return notFound(c)
  const person = await Person.get(claim.personId)
  const { scope } = claim
  if (!person || person.isDeleted || scope.kind === 'all') return c.json({ kind: scope.kind })
  if (scope.kind === 'idea') {
    const found = await Idea.resolve(person, scope.ideaId)
    return c.json(found?.access === 'group' ? { kind: 'idea', ideaTitle: found.idea.title } : { kind: 'idea' })
  }
  const event = await Event.getLive(scope.eventId)
  const member = event ? await Member.get(event.id, person.id) : null
  return c.json(event && member?.isParticipant ? { kind: 'digest', eventTitle: event.title } : { kind: 'digest' })
})

// Takes effect from the page's button or a mail app's one-click POST (a form body of
// List-Unsubscribe=One-Click, which is not read). Idempotent, and silent: no mail, no signal.
unsubscribeRoutes.post('/', async (c) => {
  const claim = verifyUnsubscribeToken(c.req.query('t'))
  if (!claim) return notFound(c)
  await apply(claim)
  return c.json({ ok: true })
})

async function apply({ personId, scope }: UnsubscribeClaim): Promise<void> {
  const at = now()
  await mutate(async (ctx) => {
    const person = await Person.get(personId, ctx.tx)
    if (!person || person.isDeleted) return
    if (scope.kind === 'all') {
      if (!person.allEmailOff) await person.update({ allEmailOff: true }, at, ctx.tx)
    } else if (scope.kind === 'idea') {
      await Subscription.off(ctx, scope.ideaId, person.id)
    } else {
      const member = await Member.get(scope.eventId, person.id, ctx.tx)
      if (member?.digestOn) await member.update({ digestOn: false }, at, ctx.tx)
    }
  }, { now: at })
}
