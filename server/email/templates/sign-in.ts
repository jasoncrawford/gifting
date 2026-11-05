import { emailChangeLinkFor, linkFor, sensitiveLinkFor } from '../../auth/links.js'
import { systemFrom } from '../headers.js'
import { MalformedPayload, registerTemplate, type RenderedEmail } from './index.js'
import { button, heading, page, paragraph } from './layout.js'

// None of these include a name: signup lets anyone put text in a mail to any address, so mail
// that can be triggered anonymously never repeats anything a stranger typed.
const from = systemFrom('noreply')

function simple(subject: string, intro: string, label: string, url: string, outro: string): RenderedEmail {
  const { html, text } = page({
    title: subject,
    preheader: intro,
    body: [heading(subject), paragraph(intro), button(label, url), paragraph(outro, { muted: true })],
  })
  return { subject, from, html, text }
}

// Payload: { purpose: 'sign_in', next }. The link is made here, when the email is sent.
registerTemplate('sign_in', async (payload, recipient, now) => {
  const next = (payload as { next?: string }).next ?? '/'
  const url = await linkFor(recipient, next, now)
  return simple(
    'Your Under Wraps sign-in link',
    'Use this link to sign in to Under Wraps.',
    'Sign in',
    url,
    "The link works for 30 days. If you didn't ask for it, you can ignore this email.",
  )
})

// Payload: { purpose: 'sensitive' }.
registerTemplate('sensitive_link', async (_payload, recipient, now) => {
  const url = await sensitiveLinkFor(recipient, now)
  return simple(
    'Confirm a change to your Under Wraps account',
    'Use this link to change your email or password, or to delete your account.',
    'Continue',
    url,
    "The link works once and expires in 15 minutes. If you didn't ask for it, you can ignore this email and your account stays as it is.",
  )
})

// Payload: { newEmail, requestedFrom }. Sent to the new address, which the outbox reads from the payload.
registerTemplate('email_change', async (payload, recipient, now) => {
  const { newEmail, requestedFrom } = payload as { newEmail: string; requestedFrom?: unknown }
  if (typeof requestedFrom !== 'string') throw new MalformedPayload('email_change without requestedFrom')
  const url = await emailChangeLinkFor(recipient.id, newEmail, requestedFrom, now)
  return simple(
    'Confirm your new email address for Under Wraps',
    'Use this link to make this the email address for an Under Wraps account.',
    'Confirm this address',
    url,
    "The link works once and expires in 15 minutes. If you didn't ask for it, you can ignore this email and nothing changes.",
  )
})
