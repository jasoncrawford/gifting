import { withoutTokens } from '../auth/token-links.js'
import { sql, UNIQUE_VIOLATION, type Db } from '../db.js'
import { UUID_PATTERN, badRequest as bad, hiddenError as hidden, isUuid } from '../http.js'
import type { MutationCtx } from '../mutate.js'
import { canComment, canSeeComment, canTag, type IdeaFacts } from '../policy/visibility.js'
import { signedUrls, storeAsSrgb } from '../storage.js'
import { service } from '../supabase.js'
import { Idea } from './idea.js'
import { Member } from './member.js'
import { Occurrence } from './occurrence.js'
import { Person, personRef, type PersonRef } from './person.js'
import { Subscription } from './subscription.js'

export const BODY_MAX = 10_000
export const IMAGES_MAX = 10
export const IMAGE_BUCKET = 'comment-images'
const READ_URL_SECONDS = 3600
export const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
}
export const TAGS_MAX = 50
// A path the upload route handed out for this idea and author, and nothing else.
const imagePath = (ideaId: string, authorId: string) =>
  new RegExp(`^${ideaId}/${authorId}/${UUID_PATTERN}\\.(${Object.values(IMAGE_EXTENSIONS).join('|')})$`)
// Used when a comment id is unknown, so an unknown id costs the same lookups as a hidden one.
const NO_IDEA = '00000000-0000-0000-0000-000000000000'
const FOREIGN_KEY_VIOLATION = '23503'
const reupload = () => bad('Upload the photo again, then post.')

export type CommentView = {
  id: string
  author: PersonRef
  body: string
  source: 'web' | 'email'
  createdAt: string
  editedAt: string | null
  images: { id: string; url: string; contentType: string }[]
  tags: PersonRef[]
  mine: boolean
}

type Row = {
  id: string
  idea_id: string
  author_id: string
  body: string
  source: 'web' | 'email'
  email_message_id: string | null
  edited_at: Date | null
  deleted_at: Date | null
  created_at: Date
}

export type VerifiedImage = { path: string; contentType: string }

export type PostInput = {
  idea: Idea
  author: Person
  body: string
  // From Comment.verifyImages, which runs before the transaction opens.
  images: VerifiedImage[]
  taggedIds: string[]
  source: 'web' | 'email'
  emailMessageId?: string
  // From the browser, once per draft. Unique per author.
  clientToken?: string
}

// Plain text, trimmed. NUL can't be stored, so it goes.
export function cleanBody(value: unknown): string {
  if (typeof value !== 'string') throw bad('Write something or add a photo.')
  const body = value.replace(/\u0000/g, '').trim()
  if ([...body].length > BODY_MAX) throw bad(`Keep it to ${BODY_MAX.toLocaleString('en-US')} characters or fewer.`)
  return body
}

export class Comment {
  constructor(
    readonly id: string,
    readonly ideaId: string,
    readonly authorId: string,
    readonly body: string,
    readonly source: 'web' | 'email',
    readonly editedAt: Date | null,
    readonly deletedAt: Date | null,
    readonly createdAt: Date,
  ) {}

  static fromRow(r: Row): Comment {
    return new Comment(r.id, r.idea_id, r.author_id, r.body, r.source, r.edited_at, r.deleted_at, r.created_at)
  }

  // A comment that exists and hasn't been deleted, together with the viewer's access to its idea.
  // Null covers every way it can be out of reach, and costs the same two lookups whichever it is.
  static async resolve(viewer: Person, id: string, db: Db = sql) {
    const [row] = isUuid(id)
      ? await db<Row[]>`select * from comments where id = ${id} and deleted_at is null`
      : []
    const found = await Idea.resolve(viewer, row?.idea_id ?? NO_IDEA, db)
    if (!row || !found || !canSeeComment(viewer.id, found.facts, row.author_id)) return null
    return { comment: Comment.fromRow(row), ...found }
  }

  // The comments among `ids` that haven't been deleted. Callers apply canSeeComment.
  static async live(ids: string[], db: Db = sql): Promise<Comment[]> {
    const valid = ids.filter(isUuid)
    if (valid.length === 0) return []
    const rows = await db<Row[]>`select * from comments where id in ${db(valid)} and deleted_at is null`
    return rows.map(Comment.fromRow)
  }

  // Whether this person already posted a comment from this email.
  static async existsForEmail(authorId: string, messageId: string, db: Db = sql): Promise<boolean> {
    return (await db`select 1 from comments where author_id = ${authorId} and email_message_id = ${messageId}`).length > 0
  }

  // The comment this author already made from this draft, if any, deleted or not: the unique index
  // counts deleted comments, so a deleted one still owns its token and is what the draft made.
  static async byToken(authorId: string, clientToken: string, db: Db = sql): Promise<Comment | null> {
    const [row] = await db<Row[]>`select * from comments where author_id = ${authorId} and client_token = ${clientToken}`
    return row ? Comment.fromRow(row) : null
  }

  // What `viewer` may read of an idea's thread: the recipient's notes, and, unless the viewer is
  // that recipient, everyone's comments. Null when the idea is out of reach.
  static async visibleFor(
    viewer: Person,
    ideaId: string,
    db: Db = sql,
  ): Promise<{ notes: CommentView[]; comments: CommentView[] } | null> {
    const found = await Idea.resolve(viewer, ideaId, db)
    if (!found) return null
    const { idea, facts, access } = found
    // The recipient's query never touches other people's comments, so how many there are can't show in its cost.
    const rows =
      access === 'own'
        ? await db<Row[]>`
            select * from comments where idea_id = ${idea.id} and deleted_at is null and author_id = ${idea.recipientId}
            order by created_at, id`
        : await db<Row[]>`
            select * from comments where idea_id = ${idea.id} and deleted_at is null order by created_at, id`
    const shown = rows.filter((r) => canSeeComment(viewer.id, facts, r.author_id))
    const views = await Comment.views(viewer, shown, db)
    const isNote = (v: CommentView) => idea.isOwn && v.author.id === idea.recipientId
    return { notes: views.filter(isNote), comments: access === 'own' ? [] : views.filter((v) => !isNote(v)) }
  }

  // Current participants other than the viewer, for the tag picker. Those who can't be tagged here,
  // the recipient above all, are marked blocked so the picker can say why.
  static async taggable(
    viewer: Person,
    idea: Idea,
    facts: IdeaFacts,
    db: Db = sql,
  ): Promise<(PersonRef & { blocked: boolean })[]> {
    const members = (await Member.current(idea.eventId, db)).filter((m) => m.participates && m.personId !== viewer.id)
    const people = new Map((await Person.getMany(members.map((m) => m.personId), db)).map((p) => [p.id, p]))
    return members.flatMap((m) => {
      const person = people.get(m.personId)
      return person ? [{ ...personRef(person), blocked: !canTag(viewer.id, { id: m.personId, participates: true }, facts) }] : []
    })
  }

  // Views for comments the caller has already cleared with canSeeComment.
  private static async views(viewer: Person, rows: Row[], db: Db): Promise<CommentView[]> {
    if (rows.length === 0) return []
    const ids = rows.map((r) => r.id)
    const images = await db<{ id: string; comment_id: string; storage_path: string; content_type: string }[]>`
      select id, comment_id, storage_path, content_type from comment_images
      where comment_id in ${db(ids)} order by created_at, id`
    const tags = await db<{ comment_id: string; person_id: string }[]>`
      select comment_id, person_id from comment_tags where comment_id in ${db(ids)} order by created_at, person_id`
    const people = new Map(
      (await Person.getMany([...new Set([...rows.map((r) => r.author_id), ...tags.map((t) => t.person_id)])], db)).map((p) => [p.id, p]),
    )
    const urls = await signedUrls(IMAGE_BUCKET, images.map((i) => i.storage_path), READ_URL_SECONDS)
    return rows.flatMap((r) => {
      const author = people.get(r.author_id)
      if (!author) return []
      return [{
        id: r.id,
        author: personRef(author),
        body: r.body,
        source: r.source,
        createdAt: r.created_at.toISOString(),
        editedAt: r.edited_at?.toISOString() ?? null,
        images: images
          .filter((i) => i.comment_id === r.id && urls.has(i.storage_path))
          .map((i) => ({ id: i.id, url: urls.get(i.storage_path)!, contentType: i.content_type })),
        tags: tags.filter((t) => t.comment_id === r.id).flatMap((t) => people.get(t.person_id) ?? []).map(personRef),
        mine: r.author_id === viewer.id,
      }]
    })
  }

  // Checks each path was issued for this author on this idea and was uploaded. The stored object's
  // own metadata decides the content type, never the client's claim; each photo is redone in sRGB. Call it before opening the
  // transaction: it talks to storage, and a connection mustn't wait on that. A storage outage throws.
  static async verifyImages(ideaId: string, authorId: string, paths: string[]): Promise<VerifiedImage[]> {
    if (paths.length === 0) return []
    if (paths.length > IMAGES_MAX) throw bad(`Add up to ${IMAGES_MAX} photos.`)
    const unique = [...new Set(paths)]
    if (!unique.every((p) => imagePath(ideaId, authorId).test(p))) throw reupload()
    return Promise.all(
      unique.map(async (path) => {
        const { data, error } = await service.storage.from(IMAGE_BUCKET).info(path)
        const status = (error as { status?: number; statusCode?: number | string } | null)
        // Only "no such object" means the upload didn't happen; anything else is storage failing.
        if (error && Number(status?.status ?? status?.statusCode) !== 404 && !/not.?found/i.test(error.message)) {
          throw new Error(`storage info failed: ${error.message}`)
        }
        if (!data?.contentType || !(data.contentType in IMAGE_EXTENSIONS)) throw reupload()
        await storeAsSrgb(IMAGE_BUCKET, path, data.contentType)
        return { path, contentType: data.contentType }
      }),
    )
  }

  // Tagged people must be current participants the policy lets this author tag. Every failure
  // reads the same, so no message says who can or can't see the thread.
  private static async checkedTags(idea: Idea, author: Person, facts: IdeaFacts, taggedIds: string[], tx: Db): Promise<string[]> {
    const ids = [...new Set(taggedIds)]
    if (ids.length === 0) return []
    const refused = () => bad('Tag only people taking part in this event.')
    if (ids.length > TAGS_MAX || !ids.every(isUuid)) throw refused()
    const members = new Map((await Member.current(idea.eventId, tx)).map((m) => [m.personId, m]))
    for (const id of ids) {
      const participates = !!members.get(id)?.isParticipant
      if (!participates || !canTag(author.id, { id, participates }, facts)) throw refused()
    }
    return ids
  }

  // The one way a comment gets made, for the web and for inbound email. Re-checks the author's
  // access inside the transaction, so a stale caller can't comment where it may not.
  static async post(ctx: MutationCtx, input: PostInput): Promise<Comment> {
    const { author, source } = input
    const found = await Idea.resolve(author, input.idea.id, ctx.tx)
    if (!found || !canComment(author.id, found.facts)) throw hidden()
    // Ordinarily caught earlier; this covers an occasion that ended while the comment was on its way.
    Occurrence.requireOpen(found.occurrenceDate, ctx.now)
    const { idea, facts } = found
    // A link that signs someone in, from any source, would be shown and mailed to the whole thread.
    const body = await withoutTokens(cleanBody(input.body), ctx.tx)
    const { images } = input
    if (!body && images.length === 0) throw bad('Write something or add a photo.')
    const taggedIds = await Comment.checkedTags(idea, author, facts, input.taggedIds, ctx.tx)

    let row: Row
    try {
      ;[row] = await ctx.tx<Row[]>`
        insert into comments (idea_id, author_id, body, source, email_message_id, client_token, created_at, updated_at)
        values (${idea.id}, ${author.id}, ${body}, ${source}, ${input.emailMessageId ?? null}, ${input.clientToken ?? null}, ${ctx.now}, ${ctx.now})
        returning *`
    } catch (err) {
      // The idea was deleted after it was looked up: the same answer as for any missing idea.
      if ((err as { code?: string }).code === FOREIGN_KEY_VIOLATION && (err as { constraint_name?: string }).constraint_name === 'comments_idea_id_fkey') {
        throw hidden()
      }
      throw err
    }
    const comment = Comment.fromRow(row)
    for (const image of images) {
      try {
        await ctx.tx`
          insert into comment_images (comment_id, storage_path, content_type, created_at)
          values (${comment.id}, ${image.path}, ${image.contentType}, ${ctx.now})`
      } catch (err) {
        // Already attached to another comment: a photo belongs to one.
        if ((err as { code?: string }).code === UNIQUE_VIOLATION) throw reupload()
        throw err
      }
    }
    for (const personId of taggedIds) {
      await ctx.tx`insert into comment_tags (comment_id, person_id, created_at) values (${comment.id}, ${personId}, ${ctx.now})`
    }

    // The author is never subscribed to their own idea if they are its recipient (the model skips
    // that), and someone who opted out stays out. Tagged people get this comment either way.
    await Subscription.autoSubscribe(ctx, idea.id, author.id)
    for (const personId of taggedIds) await Subscription.autoSubscribe(ctx, idea.id, personId)
    await ctx.log({
      eventId: idea.eventId, ideaId: idea.id, actorId: author.id, kind: 'comment_added', details: { commentId: comment.id },
    })
    const audience = await Subscription.audienceFor(idea, [author.id], ctx.tx)
    const recipients = new Set([...audience.map((p) => p.id), ...taggedIds])
    await ctx.queueEmails(
      [...recipients].map((personId) => ({
        personId,
        kind: 'comment' as const,
        dedupeKey: `comment:${comment.id}:${personId}`,
        payload: { ideaId: idea.id, commentId: comment.id },
      })),
      { sendNow: true },
    )
    ctx.signal({ kind: 'comment_added', eventId: idea.eventId, ideaId: idea.id, actorId: author.id, idea: facts })
    return comment
  }

  // Sets the new text. False if the comment was deleted in the meantime.
  async edit(body: string, at: Date, tx: Db): Promise<boolean> {
    const clean = await withoutTokens(body, tx)
    const rows = await tx`
      update comments set body = ${clean}, edited_at = ${at}, updated_at = ${at}
      where id = ${this.id} and deleted_at is null returning id`
    return rows.length > 0
  }

  // Whether the comment has a photo, for the check that a comment isn't left empty.
  async hasImages(tx: Db): Promise<boolean> {
    return (await tx`select 1 from comment_images where comment_id = ${this.id} limit 1`).length > 0
  }

  // Soft delete. Returns the storage paths to remove after commit, or null if it was already gone.
  async remove(at: Date, tx: Db): Promise<string[] | null> {
    const rows = await tx`update comments set deleted_at = ${at}, updated_at = ${at} where id = ${this.id} and deleted_at is null returning id`
    if (rows.length === 0) return null
    const images = await tx<{ storage_path: string }[]>`
      delete from comment_images where comment_id = ${this.id} returning storage_path`
    return images.map((i) => i.storage_path)
  }
}
