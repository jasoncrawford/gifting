import { notificationFrom } from '../headers.js'
import { ideaThread } from './idea-thread.js'
import { registerTemplate } from './index.js'
import { button, heading, notice, page, paragraph } from './layout.js'

// Payload: { ideaId, activityId, restored }. It goes in the idea's own thread, under the subject
// fixed when the idea was made. It says nothing about the decision or the comments.
registerTemplate('change_of_mind', async (payload, recipient, now) => {
  const { ideaId, restored } = payload as { ideaId?: unknown; restored?: unknown }
  const thread = await ideaThread(ideaId, recipient, now, { reachesGivers: true })
  const who = thread.label(thread.giftFor)
  const title = thread.idea.title
  const what = restored === true ? `${who} put ${title} back on their list` : `${who} changed their mind about ${title}`
  const more =
    restored === true
      ? 'It is back on their wish list.'
      : 'It stays on the list, moved to the bottom, and its thread is as it was.'
  const { html, text } = page({
    title: what,
    preheader: what,
    body: [
      heading(`${what}.`),
      notice(`${who} can't see the comments on this idea`),
      paragraph(more),
      paragraph('Reply to this email to add a comment.', { bold: true }),
      button('Open in Under Wraps', thread.openUrl),
    ],
    footer: thread.footer,
  })
  return {
    subject: thread.subject,
    from: notificationFrom(who),
    replyTo: thread.replyTo,
    headers: thread.headers,
    html,
    text,
  }
})
