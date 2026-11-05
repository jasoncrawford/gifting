import { Hono } from 'hono'
import { Resend } from 'resend'
import { now } from '../clock.js'
import { env } from '../env.js'
import { HttpError } from '../http.js'
import { mutate } from '../mutate.js'
import { Member } from '../models/member.js'
import { Person } from '../models/person.js'

export const webhookRoutes = new Hono()

// Resend signs every delivery (Svix scheme). Verifying needs a Resend client only for its helper;
// the key is never used to call the API.
const verifier = new Resend('re_verify_only')

type Payload = { type?: unknown; data?: unknown }

// The payload as Resend documents it: email.bounced and email.complained carry data.to, a list of
// addresses, and email.bounced carries data.bounce.type of Permanent, Transient or Undetermined.
function addressesOf(data: unknown): string[] {
  const to = (data as { to?: unknown } | null)?.to
  return Array.isArray(to) ? to.filter((a): a is string => typeof a === 'string') : []
}

const isPermanentBounce = (data: unknown): boolean => {
  const type = (data as { bounce?: { type?: unknown } } | null)?.bounce?.type
  return typeof type === 'string' && type.toLowerCase() === 'permanent'
}

// Marks the people who hold these addresses now. Repeats and out-of-order deliveries change nothing.
// Only a bounce is announced: the event page then shows it to the other participants. A complaint
// stops mail without showing the others anything.
async function markUndeliverable(addresses: string[], status: 'bounced' | 'complained'): Promise<void> {
  const at = now()
  await mutate(async (ctx) => {
    for (const address of new Set(addresses)) {
      const personId = await Person.markUndeliverable(address, status, at, ctx.tx)
      if (!personId || status !== 'bounced') continue
      for (const eventId of await Member.liveEventIdsOf(personId, ctx.tx)) {
        ctx.signal({ kind: 'members_changed', eventId, actorId: personId, idea: null })
      }
    }
  }, { now: at })
}

const handlers: Record<string, (data: unknown) => Promise<void>> = {
  'email.bounced': async (data) => {
    if (isPermanentBounce(data)) await markUndeliverable(addressesOf(data), 'bounced')
  },
  'email.complained': (data) => markUndeliverable(addressesOf(data), 'complained'),
}

// No session: the signature on the raw body is the only credential.
webhookRoutes.post('/resend', async (c) => {
  const raw = await c.req.text()
  let event: Payload
  try {
    // Resend's verify checks the timestamp window against real time (Date.now()); this clock isn't injectable.
    event = verifier.webhooks.verify({
      payload: raw,
      headers: {
        id: c.req.header('svix-id') ?? '',
        timestamp: c.req.header('svix-timestamp') ?? '',
        signature: c.req.header('svix-signature') ?? '',
      },
      webhookSecret: env.RESEND_WEBHOOK_SECRET,
    }) as Payload
  } catch (err) {
    // A good signature over text that isn't JSON is a malformed request, not a forgery.
    if (err instanceof SyntaxError) throw new HttpError(400, { error: 'Send a JSON object.' })
    throw new HttpError(401, { error: 'Invalid signature.' })
  }
  const handler = typeof event?.type === 'string' ? handlers[event.type] : undefined
  if (handler) await handler(event.data)
  return c.json({ ok: true })
})
