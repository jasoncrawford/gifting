import { sql } from '../../db.js'
import { isUuid } from '../../http.js'
import { IMAGE_BUCKET } from '../../models/comment.js'
import { Person } from '../../models/person.js'
import { canSeeComment } from '../../policy/visibility.js'
import { signedUrls, YEAR_SECONDS } from '../../storage.js'
import { notificationFrom } from '../headers.js'
import { ideaThread } from './idea-thread.js'
import { MalformedPayload, Withheld, registerTemplate } from './index.js'
import { byline, button, heading, notice, page, paragraph, photo, richText } from './layout.js'

// Payload: { ideaId, commentId }. The text and photos are read when the mail is sent, through the
// same policy as the page, so a comment that has since been deleted or hidden is never mailed.
registerTemplate('comment', async (payload, recipient, now) => {
  const { ideaId, commentId } = payload as { ideaId?: unknown; commentId?: unknown }
  const thread = await ideaThread(ideaId, recipient, now)
  if (typeof commentId !== 'string' || !isUuid(commentId)) throw new MalformedPayload('bad comment id')
  const [comment] = await sql`
    select author_id, body from comments where id = ${commentId} and idea_id = ${thread.idea.id} and deleted_at is null`
  if (!comment || !canSeeComment(recipient.id, thread.facts, comment.author_id)) throw new Withheld('comment not visible')
  const writer = await Person.get(comment.author_id)
  const author = writer ? thread.label(writer) : 'Someone'
  const giftFor = thread.label(thread.giftFor)
  const images = await sql`
    select storage_path from comment_images where comment_id = ${commentId} order by created_at, id`
  const urls = await signedUrls(IMAGE_BUCKET, images.map((i) => i.storage_path), YEAR_SECONDS)
  const shown = images.flatMap((i) => urls.get(i.storage_path) ?? [])

  const heads = `${thread.idea.title}, for ${giftFor}`
  const photos = shown.map((url, i) =>
    photo(url, shown.length === 1 ? `Photo from ${author}` : `Photo ${i + 1} of ${shown.length} from ${author}`),
  )
  // The recipient's own note is the one thing on their idea they can read.
  const isNote = comment.author_id === thread.idea.recipientId
  const face = { id: comment.author_id, fullName: writer?.name ?? '', photoUrl: writer?.photoUrl ?? null }
  const said = byline(face, author, isNote ? 'added a note' : 'commented', richText(comment.body), comment.body)
  const { html, text } = page({
    title: heads,
    preheader: [...`${author}: ${comment.body}`].slice(0, 120).join(''),
    body: [
      heading(heads),
      notice(
        isNote
          ? `${giftFor} can see this note, but not the comments or the decision.`
          : `${giftFor} can't see this`,
      ),
      said,
      ...photos,
      paragraph('Reply to this email to add a comment.', { bold: true }),
      button('Open in Under Wraps', thread.openUrl),
    ],
    footer: thread.footer,
  })
  return {
    subject: thread.subject,
    from: notificationFrom(author),
    replyTo: thread.replyTo,
    headers: thread.headers,
    html,
    text,
  }
})
