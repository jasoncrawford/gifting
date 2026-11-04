import { env } from '../../env.js'

export type EmailKind =
  | 'sign_in'
  | 'sensitive_link'
  | 'email_change'
  | 'invitation'
  | 'comment'
  | 'change_of_mind'
  | 'deleted_gift'
  | 'bounce_back'
  | 'digest'
  | 'reminder'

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

// Later tasks register the real template for each kind.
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
  return template(payload, recipient, now)
}

// Placeholder with no payload content, until a real template is registered.
const stub: Template = async () => ({
  subject: 'Under Wraps',
  html: '<p>Open Under Wraps to see what is new.</p>',
  text: 'Open Under Wraps to see what is new.',
  from: `Under Wraps <noreply@${env.MAIL_DOMAIN}>`,
})

for (const kind of [
  'sign_in', 'sensitive_link', 'email_change', 'invitation', 'comment', 'change_of_mind',
  'deleted_gift', 'bounce_back', 'digest', 'reminder',
] as const) {
  registerTemplate(kind, stub)
}
