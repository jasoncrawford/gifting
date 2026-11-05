import { linkFor } from '../../auth/links.js'
import { env } from '../../env.js'
import { isUuid } from '../../http.js'
import { Idea } from '../../models/idea.js'
import { Person } from '../../models/person.js'
import { headerSet, headerText, newMessageId, systemFrom } from '../headers.js'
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
  too_long: {
    subject: "We couldn't post your reply",
    heading: 'Your reply is too long',
    lines: [
      'Comments can have up to 10,000 characters, and yours had more, so it was not added. We would rather not cut it short for you.',
      'Shorten it and send it again, or comment in Under Wraps.',
    ],
    idea: true,
  },
  closed: {
    subject: "We couldn't post your reply",
    heading: 'That event is over',
    lines: ['Past events are read-only, so your reply was not added.'],
    idea: false,
  },
  rate_limited: {
    subject: "We couldn't post your reply",
    heading: "You've sent a lot of replies this hour",
    lines: [
      "We add up to 30 replies by email an hour, so this one was not added. Others this hour won't be either, and we won't send another note about them.",
      'You can still comment in Under Wraps.',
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

// Payload: { reason, ideaId?, skipped?, extraPhotos? }. skipped names the files left out, and
// extraPhotos counts photos past the limit of ten; both come from the sender's own reply. The link signs the person in and opens the idea only when they can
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
  const { skipped, extraPhotos } = payload as { skipped?: unknown; extraPhotos?: unknown }
  const names = Array.isArray(skipped)
    ? skipped.filter((n): n is string => typeof n === 'string').map((n) => headerText(n).slice(0, 120) || 'Unnamed file').slice(0, 20)
    : []
  const extra = typeof extraPhotos === 'number' && Number.isInteger(extraPhotos) && extraPhotos > 0 ? extraPhotos : 0
  const left: string[] = []
  if (names.length > 0) left.push(`Left out: ${names.join(', ')}.`)
  if (extra > 0) left.push(`A comment can have up to 10 photos, so ${extra} more ${extra === 1 ? 'photo was' : 'photos were'} left out.`)
  const { html, text } = page({
    title: note.heading,
    body: [heading(note.heading), ...note.lines.map((l) => paragraph(l)), ...left.map((l) => paragraph(l)), button(label, url)],
  })
  return {
    subject: note.subject,
    from: systemFrom('notifications'),
    headers: headerSet({ 'Message-ID': newMessageId(), 'Auto-Submitted': 'auto-generated' }),
    html,
    text,
  }
})
