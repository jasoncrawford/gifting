import { env } from '../../env.js'
import { headerSet, headerText } from '../headers.js'

// Every kind of email. The leak test goes through this list, so a new kind has to be handled there.
export const EMAIL_KINDS = [
  'sign_in', 'sensitive_link', 'email_change', 'invitation', 'comment', 'change_of_mind',
  'deleted_gift', 'bounce_back', 'digest', 'reminder',
] as const
export type EmailKind = (typeof EMAIL_KINDS)[number]

// Thrown by a template that must not produce this mail for this person any more: they can't see
// its content, or it no longer exists. The outbox drops the row instead of retrying.
export class Withheld extends Error {}

// A payload that is not shaped as its template needs. It is dropped like any refusal, but it means
// something upstream queued a bad row, so the outbox logs it.
export class MalformedPayload extends Withheld {}

export type Recipient = { id: string; name: string; email: string }
export type RenderedEmail = {
  subject: string
  html: string
  text: string
  from: string
  replyTo?: string
  headers?: Record<string, string>
}
export type Template = (payload: object, recipient: Recipient, now: Date) => Promise<RenderedEmail>

const templates = new Map<EmailKind, Template>()

// Each template file registers its own kind; templates/all.ts is the one place that loads them.
export function registerTemplate(kind: EmailKind, fn: Template): void {
  templates.set(kind, fn)
}

export async function render(
  kind: EmailKind,
  payload: object,
  recipient: Recipient,
  now: Date,
): Promise<RenderedEmail> {
  const template = templates.get(kind)
  if (!template) throw new Error(`No email template for kind ${kind}`)
  const mail = await template(payload, recipient, now)
  // Whatever a template built, nothing typed by a user can leave through a header.
  return {
    ...mail,
    subject: headerText(mail.subject),
    from: headerText(mail.from),
    replyTo: mail.replyTo === undefined ? undefined : headerText(mail.replyTo),
    // Every message we send is automatic, which tells auto-responders to leave it alone and keeps
    // two mailboxes from answering each other forever.
    headers: headerSet({ 'Auto-Submitted': 'auto-generated', ...mail.headers }),
  }
}

// Placeholder with no payload content, until a real template is registered.
const stub: Template = async () => ({
  subject: 'Under Wraps',
  html: '<p>Open Under Wraps to see what is new.</p>',
  text: 'Open Under Wraps to see what is new.',
  from: `Under Wraps <noreply@${env.MAIL_DOMAIN}>`,
})

// Digest and reminder arrive with the daily jobs.
for (const kind of ['digest', 'reminder'] as const) registerTemplate(kind, stub)
