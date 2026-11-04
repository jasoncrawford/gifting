import { linkFor, sensitiveLinkFor } from '../../auth/links.js'
import { env } from '../../env.js'
import { registerTemplate, type RenderedEmail } from './index.js'

// Plain for now; the email styling task restyles these.
const from = `Under Wraps <noreply@${env.MAIL_DOMAIN}>`
const escape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function simple(subject: string, intro: string, button: string, url: string, outro: string): RenderedEmail {
  return {
    subject,
    from,
    text: `${intro}\n\n${button}: ${url}\n\n${outro}`,
    html: `<p>${escape(intro)}</p><p><a href="${escape(url)}">${escape(button)}</a></p><p>${escape(outro)}</p>`,
  }
}

// Payload: { purpose: 'sign_in', next }. The link is made here, when the email is sent.
registerTemplate('sign_in', async (payload, recipient, now) => {
  const next = (payload as { next?: string }).next ?? '/'
  const url = await linkFor(recipient.id, next, now)
  return simple(
    'Your Under Wraps sign-in link',
    `Hi ${recipient.name}, use this link to sign in to Under Wraps.`,
    'Sign in',
    url,
    'The link works for 30 days. If you didn\'t ask for it, you can ignore this email.',
  )
})

// Payload: { purpose: 'sensitive' }.
registerTemplate('sensitive_link', async (_payload, recipient, now) => {
  const url = await sensitiveLinkFor(recipient.id, now)
  return simple(
    'Confirm a change to your Under Wraps account',
    `Hi ${recipient.name}, use this link to change your email or password, or to delete your account.`,
    'Continue',
    url,
    'The link works once and expires in 15 minutes. If you didn\'t ask for it, you can ignore this email and your account stays as it is.',
  )
})
