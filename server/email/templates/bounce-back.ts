import { linkFor } from '../../auth/links.js'
import { env } from '../../env.js'
import { isUuid } from '../../http.js'
import { Idea } from '../../models/idea.js'
import { Person } from '../../models/person.js'
import { headerSet, newMessageId, systemFrom } from '../headers.js'
import { registerTemplate } from './index.js'
import { button, heading, page, paragraph } from './layout.js'

type Note = { subject: string; heading: string; lines: string[]; idea: boolean }

// Why a reply by email wasn't posted, or wasn't posted whole. `idea` says whether the note may
// point at the idea; sender_mismatch never does, and no reason shows a title.
const NOTES: Record<string, Note> = {
  revoked: {
    subject: "We couldn't post your reply",
    heading: "We couldn't post your reply",
    lines: ['The address you replied to has been turned off, so your reply was not added.', 'You can still comment in Under Wraps.'],
    idea: true,
  },
  idea_deleted: {
    subject: "We couldn't post your reply",
    heading: 'That idea was deleted',
    lines: ['The idea you replied to has been deleted, so your reply was not added.'],
    idea: false,
  },
  sender_mismatch: {
    subject: "We couldn't post a reply",
    heading: "We couldn't post a reply",
    lines: [
      'We received a reply to an Under Wraps email from an address that is not the one on your account, so it was not added.',
      "If it was you, reply from the address we have for you, or comment in Under Wraps. If it wasn't, you don't need to do anything.",
    ],
    idea: false,
  },
  no_access: {
    subject: "We couldn't post your reply",
    heading: "We couldn't post your reply",
    lines: ["You can't comment there any more, so your reply was not added."],
    idea: false,
  },
  empty: {
    subject: "We couldn't post your reply",
    heading: "We couldn't post your reply",
    lines: [
      'We found no text or photos in it. We leave out quoted messages and signatures, so a reply with only those has nothing to post.',
      'Try again with a few words, or comment in Under Wraps.',
    ],
    idea: true,
  },
  files_skipped: {
    subject: "Some of your attachments weren't added",
    heading: "Some of your attachments weren't added",
    lines: [
      'Your reply was posted, but we only add photos (JPEG, PNG, WebP or GIF, up to 10 MB each). Other files, and small images that look like signature logos, were left out.',
    ],
    idea: true,
  },
  digest_reply: {
    subject: 'About replying to the digest',
    heading: "Replies to the digest aren't posted",
    lines: [
      "A reply to the daily digest can't tell which idea it is for, so it was not added.",
      'Use the Reply link beside an idea in the digest, which opens that idea ready for a comment.',
    ],
    idea: false,
  },
}

// Payload: { reason, ideaId? }. The link signs the person in and opens the idea only when they can
// see it now; every other case links to the home page. sender_mismatch has no sign-in link at all,
// since the sender is not known to be the person: it points at the plain address.
registerTemplate('bounce_back', async (payload, recipient, now) => {
  const { reason, ideaId } = payload as { reason?: unknown; ideaId?: unknown }
  const note = typeof reason === 'string' && Object.hasOwn(NOTES, reason) ? NOTES[reason] : null
  if (!note) throw new Error(`Unknown bounce-back reason ${String(reason)}`)

  let url = env.APP_URL
  let label = 'Open Under Wraps'
  if (reason !== 'sender_mismatch') {
    let next = '/'
    if (note.idea && typeof ideaId === 'string' && isUuid(ideaId)) {
      const person = await Person.get(recipient.id)
      if (person && (await Idea.resolve(person, ideaId))) next = `/ideas/${ideaId}`
    }
    url = await linkFor(recipient.id, next, now)
    label = next === '/' ? 'Open Under Wraps' : 'Comment in Under Wraps'
  }
  const { html, text } = page({
    title: note.heading,
    body: [heading(note.heading), ...note.lines.map((l) => paragraph(l)), button(label, url)],
  })
  return {
    subject: note.subject,
    from: systemFrom('notifications'),
    headers: headerSet({ 'Message-ID': newMessageId(), 'Auto-Submitted': 'auto-generated' }),
    html,
    text,
  }
})
