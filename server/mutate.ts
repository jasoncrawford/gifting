import type postgres from 'postgres'
import { withTx } from './db.js'
import { flushOutbox, queueOutbox, type QueuedEmail } from './email/outbox.js'
import type { EmailKind } from './email/templates/index.js'
import { Member } from './models/member.js'
import { sendSignals, type SignalMessage } from './realtime/signal.js'
import { signalsRecipient, type ChangeKind, type IdeaFacts } from './policy/visibility.js'

const POST_COMMIT_CAP_MS = 2000

type SignalBase = { eventId: string; ideaId?: string; actorId: string }
// Every kind that can be hidden from someone needs the idea's facts. For a deleted
// idea, pass the facts captured before deleting.
export type SignalRequest =
  | (SignalBase & { kind: 'members_changed' | 'event_changed'; idea: IdeaFacts | null })
  | (SignalBase & { kind: Exclude<ChangeKind, 'members_changed' | 'event_changed'>; idea: IdeaFacts })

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
  const targets = new Map<string, ReturnType<typeof Member.signalTargets>>()
  for (const s of requests) {
    const rule = signalsRecipient(s.kind, s.idea, s.actorId)
    if (rule !== 'all' && !s.idea) {
      // Fail closed: without the idea we can't tell who must not hear about it.
      console.error(`signal ${s.kind} for event ${s.eventId} dropped: no idea facts`)
      continue
    }
    if (!targets.has(s.eventId)) targets.set(s.eventId, Member.signalTargets(s.eventId))
    const payload = s.ideaId === undefined ? { eventId: s.eventId } : { eventId: s.eventId, ideaId: s.ideaId }
    for (const p of await targets.get(s.eventId)!) {
      if (rule === 'recipient_only' && p.personId !== s.idea?.recipientId) continue
      if (rule === 'not_recipient' && p.personId === s.idea?.recipientId) continue
      // One signal per person for the same event and idea, however many changes.
      messages.set(`${p.authUserId}:${s.eventId}:${s.ideaId ?? ''}`, {
        topic: `user:${p.authUserId}`,
        event: 'changed',
        payload,
      })
    }
  }
  return [...messages.values()]
}

async function afterCommit(emailIds: string[], signals: SignalRequest[], now: Date, deadline: number): Promise<void> {
  const swallow = (what: string) => (err: unknown) => console.error(`${what} failed:`, err)
  await Promise.all([
    emailIds.length > 0
      ? flushOutbox(emailIds.length, now, { ids: emailIds, deadline }).catch(swallow('email send'))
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
  const deadline = Date.now() + POST_COMMIT_CAP_MS
  let timer: NodeJS.Timeout | undefined
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, POST_COMMIT_CAP_MS)
  })
  await Promise.race([afterCommit(emailIds, signals, now, deadline), cap])
  clearTimeout(timer)
  return result
}
