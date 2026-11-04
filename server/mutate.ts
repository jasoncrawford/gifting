import type postgres from 'postgres'
import { withTx, sql } from './db.js'
import { flushOutbox, queueOutbox, type QueuedEmail } from './email/outbox.js'
import type { EmailKind } from './email/templates/index.js'
import { sendSignals, type SignalMessage } from './realtime/signal.js'
import { signalsRecipient, type ChangeKind, type IdeaFacts } from './policy/visibility.js'

const POST_COMMIT_CAP_MS = 2000

export type SignalRequest = {
  eventId: string
  ideaId?: string
  kind: ChangeKind
  idea: IdeaFacts | null
  actorId: string
}

export type MutationCtx = {
  tx: postgres.TransactionSql
  now: Date
  // Returns the new activity row's id, for later dedupe keys.
  log(a: { eventId: string; ideaId?: string; actorId: string; kind: string; details?: object }): Promise<string>
  queueEmail(e: QueuedEmail & { kind: EmailKind; sendNow?: boolean }): Promise<void>
  signal(s: SignalRequest): void
}

// Current participants of the event who have a login, filtered by the secrecy policy.
async function signalMessages(requests: SignalRequest[]): Promise<SignalMessage[]> {
  const messages = new Map<string, SignalMessage>()
  for (const s of requests) {
    const rule = signalsRecipient(s.kind, s.idea, s.actorId)
    const people = await sql<{ id: string; auth_user_id: string }[]>`
      select p.id, p.auth_user_id from event_members m
      join people p on p.id = m.person_id
      where m.event_id = ${s.eventId} and m.participates and m.removed_at is null
        and p.auth_user_id is not null`
    const payload = s.ideaId === undefined ? { eventId: s.eventId } : { eventId: s.eventId, ideaId: s.ideaId }
    for (const p of people) {
      if (rule === 'recipient_only' && p.id !== s.idea?.recipientId) continue
      if (rule === 'not_recipient' && p.id === s.idea?.recipientId) continue
      // One signal per person for the same event and idea, however many changes.
      messages.set(`${p.auth_user_id}:${s.eventId}:${s.ideaId ?? ''}`, {
        topic: `user:${p.auth_user_id}`,
        event: 'changed',
        payload,
      })
    }
  }
  return [...messages.values()]
}

async function afterCommit(emailIds: string[], signals: SignalRequest[], now: Date): Promise<void> {
  const swallow = (what: string) => (err: unknown) => console.error(`${what} failed:`, err)
  await Promise.all([
    emailIds.length > 0
      ? flushOutbox(emailIds.length, now, emailIds).catch(swallow('email send'))
      : undefined,
    signals.length > 0
      ? signalMessages(signals).then(sendSignals).catch(swallow('signal'))
      : undefined,
  ])
}

export async function mutate<T>(fn: (ctx: MutationCtx) => Promise<T>, opts: { now?: Date } = {}): Promise<T> {
  const now = opts.now ?? new Date()
  const emailIds: string[] = []
  const signals: SignalRequest[] = []

  const result = await withTx((tx) =>
    fn({
      tx,
      now,
      async log(a) {
        const [row] = await tx`
          insert into activity_log (event_id, idea_id, actor_id, kind, details)
          values (${a.eventId}, ${a.ideaId ?? null}, ${a.actorId}, ${a.kind},
                  ${tx.json((a.details ?? {}) as postgres.JSONValue)})
          returning id`
        return row.id as string
      },
      async queueEmail({ sendNow, ...e }) {
        const id = await queueOutbox(tx, e)
        if (id && sendNow) emailIds.push(id)
      },
      signal(s) {
        signals.push(s)
      },
    }),
  )

  // Only reached after commit. Whatever is unsent when the cap hits stays for the cron.
  let timer: NodeJS.Timeout | undefined
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, POST_COMMIT_CAP_MS)
  })
  await Promise.race([afterCommit(emailIds, signals, now), cap])
  clearTimeout(timer)
  return result
}
