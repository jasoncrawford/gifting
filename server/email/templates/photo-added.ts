import { linkFor } from '../../auth/links.js'
import { isUuid } from '../../http.js'
import { Person } from '../../models/person.js'
import { headerSet, newMessageId, systemFrom } from '../headers.js'
import { MalformedPayload, Withheld, registerTemplate } from './index.js'
import { button, footer, heading, page, paragraph, photo } from './layout.js'

// Payload: { uploaderId }. Sent once, to someone who has signed in, when another person adds their
// photo. The recipient is read fresh: if the photo is gone or they have since chosen their own,
// there is nothing to tell them.
registerTemplate('photo_added', async (payload, recipient, now) => {
  const { uploaderId } = payload as { uploaderId?: unknown }
  if (typeof uploaderId !== 'string' || !isUuid(uploaderId)) throw new MalformedPayload('bad uploader id')
  const [person, uploader] = await Promise.all([Person.get(recipient.id), Person.get(uploaderId)])
  const url = person?.photoUrl
  if (!person || !url || person.photoChosenAt !== null) throw new Withheld('no photo to tell them about')
  const by = uploader && uploader.id !== person.id ? uploader.name : 'Someone'

  const { html, text } = page({
    title: `${by} added a photo of you`,
    preheader: 'Anyone on your events can see it. You can keep, change or remove it.',
    body: [
      heading(`${by} added a photo of you`),
      photo(url, 'Your photo'),
      paragraph('Anyone on your events can see it. You can keep it, change it or remove it whenever you like.'),
      button('Change or remove it', await linkFor(recipient, '/settings', now)),
    ],
    footer: footer(`You're getting this because ${by} added a photo of you on Under Wraps.`),
  })
  return {
    subject: `${by} added a photo of you on Under Wraps`,
    from: systemFrom('notifications'),
    headers: headerSet({ 'Message-ID': newMessageId(), 'Auto-Submitted': 'auto-generated' }),
    html,
    text,
  }
})
