import { codeFor, emailChangeLinkFor, linkFor, sensitiveLinkFor, type LinkTo } from '../../auth/links.js'
import { systemFrom } from '../headers.js'
import { MalformedPayload, registerTemplate, type RenderedEmail } from './index.js'
import { button, code, heading, page, paragraph, type Part } from './layout.js'

// None of these include a name: signup lets anyone put text in a mail to any address, so mail
// that can be triggered anonymously never repeats anything a stranger typed.
const from = systemFrom('noreply')

function simple(subject: string, intro: string, label: string, url: string, outro: string, extra: Part[] = []): RenderedEmail {
  const { html, text } = page({
    title: subject,
    preheader: intro,
    body: [heading(subject), paragraph(intro), button(label, url), ...extra, paragraph(outro, { muted: true })],
  })
  return { subject, from, html, text }
}

// Links in mail always open in the browser. Someone using Under Wraps from their home screen on
// an iPhone, or on another device, types this code in instead.
async function withCode(recipient: LinkTo, next: string, now: Date): Promise<Part[]> {
  return [
    paragraph('Or enter this code where you asked for the email. It works once, for 15 minutes.'),
    code(await codeFor(recipient, next, now)),
  ]
}

// Payload: { purpose: 'sign_in', next, alreadyHadAccount? }. The link is made here, when the email is
// sent. alreadyHadAccount is set when the request came from the sign-up form for an address that already
// has an account: the mail says so, so the owner isn't left wondering why a sign-in link arrived.
registerTemplate('sign_in', async (payload, recipient, now) => {
  const { next = '/', alreadyHadAccount } = payload as { next?: string; alreadyHadAccount?: boolean }
  const url = await linkFor(recipient, next, now)
  const extra = await withCode(recipient, next, now)
  if (alreadyHadAccount) {
    return simple(
      'You already have an Under Wraps account',
      'Someone tried to create an Under Wraps account with this email address, but it already has one. Use this link to sign in.',
      'Sign in',
      url,
      "The link works for 30 days. If you didn't ask for it, you can ignore this email.",
      extra,
    )
  }
  return simple(
    'Your Under Wraps sign-in link',
    'Use this link to sign in to Under Wraps.',
    'Sign in',
    url,
    "The link works for 30 days. If you didn't ask for it, you can ignore this email.",
    extra,
  )
})

// Payload: { next }. Sent from the sign-up form to an address with no account yet. Opening the link
// confirms the address, and the person then finishes their profile.
registerTemplate('sign_up', async (payload, recipient, now) => {
  const next = (payload as { next?: string }).next ?? '/welcome'
  const url = await linkFor(recipient, next, now)
  const extra = await withCode(recipient, next, now)
  return simple(
    'Confirm your email for Under Wraps',
    'Confirm your email address to finish creating your Under Wraps account.',
    'Confirm email',
    url,
    "The link works for 30 days. If you didn't try to create an account, you can ignore this email.",
    extra,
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
