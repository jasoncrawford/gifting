import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { afterResponse, atLeast } from '../background.js'
import { requireViewer } from '../auth/session.js'
import { now } from '../clock.js'
import { HttpError, badRequest as bad, hiddenError as hidden, isUuid, notFound, readJson } from '../http.js'
import { mutate } from '../mutate.js'
import { Comment, IMAGE_BUCKET, IMAGE_EXTENSIONS, UNIQUE_VIOLATION, cleanBody } from '../models/comment.js'
import { Idea } from '../models/idea.js'
import { Occurrence } from '../models/occurrence.js'
import { RateLimit } from '../models/rate-limit.js'
import { Subscription } from '../models/subscription.js'
import { canComment, canSubscribe } from '../policy/visibility.js'
import { removeObjects } from '../storage.js'
import { service } from '../supabase.js'

export const commentRoutes = new Hono()

// A recipient acting on their own idea always takes at least this long: who gets mail, and how
// many, depends on subscribers they can't see, and the response time mustn't show it.
const OWN_ACTION_FLOOR_MS = 200
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
const UPLOADS_PER_HOUR = 60

function idList(value: unknown, what: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) throw bad(`${what} must be a list.`)
  return value
}

commentRoutes.get('/ideas/:id/comments', async (c) => {
  const viewer = await requireViewer(c)
  const result = await Comment.visibleFor(viewer, c.req.param('id'))
  return result ? c.json(result) : notFound(c)
})

commentRoutes.post('/ideas/:id/comments', async (c) => {
  const viewer = await requireViewer(c)
  const id = c.req.param('id')
  const first = await Idea.resolve(viewer, id)
  if (!first || !canComment(viewer.id, first.facts)) return notFound(c)
  const at = now()
  Occurrence.requireOpen(first.occurrenceDate, at)
  const body = await readJson(c)
  const text = cleanBody(body.body)
  const imagePaths = idList(body.imagePaths, 'Photos')
  const taggedIds = idList(body.taggedIds, 'Tags')
  const clientToken = body.clientToken
  if (clientToken !== undefined && (typeof clientToken !== 'string' || !isUuid(clientToken))) throw bad('Something went wrong. Try again.')
  // A draft already posted answers with its comment, and sends nothing more.
  const earlier = async () => {
    if (!clientToken) return null
    const found = await Comment.byToken(viewer.id, clientToken)
    if (found && found.ideaId !== id) throw bad('Something went wrong. Try again.')
    return found
  }
  const run = async () => {
    const repeat = await earlier()
    if (repeat) return { made: repeat, repeated: true }
    // Storage is asked before the transaction opens; post re-checks the author's access inside it.
    const images = await Comment.verifyImages(id, viewer.id, imagePaths)
    try {
      const made = await mutate(
        (ctx) => Comment.post(ctx, { idea: first.idea, author: viewer, body: text, images, taggedIds, source: 'web', clientToken }),
        { now: at },
      )
      return { made, repeated: false }
    } catch (err) {
      // Two posts of one draft at the same moment: the loser gets the winner's comment.
      const raced = (err as { code?: string }).code === UNIQUE_VIOLATION && (await earlier())
      if (raced) return { made: raced, repeated: true }
      throw err
    }
  }
  const { made, repeated } = await (first.access === 'own' ? atLeast(OWN_ACTION_FLOOR_MS, run) : run())
  return c.json({ id: made.id }, repeated ? 200 : 201)
})

// A comment's author may change or remove it. Someone who can read it but didn't write it is told
// so; anyone who can't read it gets the standard 404, as for a comment that doesn't exist.
async function authored(c: Parameters<typeof requireViewer>[0]) {
  const viewer = await requireViewer(c)
  const id = c.req.param('id') ?? ''
  const first = await Comment.resolve(viewer, id)
  return { viewer, id, first }
}
const notAuthor = () => new HttpError(403, { error: 'Only the person who wrote this can do that.' })

commentRoutes.patch('/comments/:id', async (c) => {
  const { viewer, id, first } = await authored(c)
  if (!first) return notFound(c)
  if (first.comment.authorId !== viewer.id) throw notAuthor()
  const at = now()
  Occurrence.requireOpen(first.occurrenceDate, at)
  const body = await readJson(c)
  const text = cleanBody(body.body)
  const run = () =>
    mutate(
      async (ctx) => {
        const found = await Comment.resolve(viewer, id, ctx.tx)
        if (!found) throw hidden()
        if (found.comment.authorId !== viewer.id) throw notAuthor()
        if (!text && !(await found.comment.hasImages(ctx.tx))) throw bad('Write something or add a photo.')
        if (!(await found.comment.edit(text, at, ctx.tx))) throw hidden()
        ctx.signal({
          kind: 'comment_changed', eventId: found.idea.eventId, ideaId: found.idea.id, actorId: viewer.id, idea: found.facts,
        })
      },
      { now: at },
    )
  await (first.access === 'own' ? atLeast(OWN_ACTION_FLOOR_MS, run) : run())
  return c.json({ ok: true })
})

commentRoutes.delete('/comments/:id', async (c) => {
  const { viewer, id, first } = await authored(c)
  if (!first) return notFound(c)
  if (first.comment.authorId !== viewer.id) throw notAuthor()
  const at = now()
  Occurrence.requireOpen(first.occurrenceDate, at)
  const run = () =>
    mutate(
      async (ctx) => {
        const found = await Comment.resolve(viewer, id, ctx.tx)
        if (!found) throw hidden()
        if (found.comment.authorId !== viewer.id) throw notAuthor()
        const paths = await found.comment.remove(at, ctx.tx)
        if (!paths) throw hidden()
        ctx.signal({
          kind: 'comment_changed', eventId: found.idea.eventId, ideaId: found.idea.id, actorId: viewer.id, idea: found.facts,
        })
        return paths
      },
      { now: at },
    )
  const photos = await (first.access === 'own' ? atLeast(OWN_ACTION_FLOOR_MS, run) : run())
  // After commit, and off the response, so a photo count can't show in its timing.
  afterResponse(removeObjects(IMAGE_BUCKET, photos))
  return c.json({ ok: true })
})

commentRoutes.post('/uploads', async (c) => {
  const viewer = await requireViewer(c)
  const body = await readJson(c)
  const found = typeof body.ideaId === 'string' ? await Idea.resolve(viewer, body.ideaId) : null
  if (!found || !canComment(viewer.id, found.facts)) return notFound(c)
  Occurrence.requireOpen(found.occurrenceDate, now())
  const ext = typeof body.contentType === 'string' ? IMAGE_EXTENSIONS[body.contentType] : undefined
  if (!ext) throw bad('Photos can be JPEG, PNG, WebP or GIF.')
  const { size } = body
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > MAX_UPLOAD_BYTES) {
    throw bad('Photos can be up to 10 MB.')
  }
  if (!(await RateLimit.hit(`comment-image:person:${viewer.id}`, UPLOADS_PER_HOUR, 3600, now()))) {
    throw new HttpError(429, { error: 'Too many uploads. Try again later.' })
  }
  const path = `${found.idea.id}/${viewer.id}/${randomUUID()}.${ext}`
  const { data, error } = await service.storage.from(IMAGE_BUCKET).createSignedUploadUrl(path)
  if (error || !data) throw new Error(`createSignedUploadUrl failed: ${error?.message}`)
  return c.json({ uploadUrl: data.signedUrl, token: data.token, path })
})

commentRoutes.get('/ideas/:id/taggable', async (c) => {
  const viewer = await requireViewer(c)
  const found = await Idea.resolve(viewer, c.req.param('id'))
  if (!found || !canComment(viewer.id, found.facts)) return notFound(c)
  return c.json({ people: await Comment.taggable(viewer, found.idea, found.facts) })
})

// Switching email about an idea on or off. A recipient has nothing to subscribe to, even on their
// own idea: the toggle would imply there is, so both routes give them the standard 404.
commentRoutes.get('/ideas/:id/subscription', async (c) => {
  const viewer = await requireViewer(c)
  const found = await Idea.resolve(viewer, c.req.param('id'))
  if (!found || !canSubscribe(viewer.id, found.facts)) return notFound(c)
  return c.json({ on: await Subscription.isOn(found.idea.id, viewer.id) })
})

commentRoutes.put('/ideas/:id/subscription', async (c) => {
  const viewer = await requireViewer(c)
  const id = c.req.param('id')
  const found = await Idea.resolve(viewer, id)
  if (!found || !canSubscribe(viewer.id, found.facts)) return notFound(c)
  const at = now()
  Occurrence.requireOpen(found.occurrenceDate, at)
  const body = await readJson(c)
  if (typeof body.on !== 'boolean') throw bad('Say whether you want email about this idea.')
  await mutate(async (ctx) => {
    const current = await Idea.resolve(viewer, id, ctx.tx)
    if (!current || !canSubscribe(viewer.id, current.facts)) throw hidden()
    await (body.on ? Subscription.on : Subscription.off)(ctx, id, viewer.id)
  }, { now: at })
  return c.json({ on: body.on })
})
