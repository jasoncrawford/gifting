import type postgres from 'postgres'
import { sql, type Db } from '../db.js'
import { isUuid } from '../http.js'
import { Event } from '../models/event.js'
import { Idea } from '../models/idea.js'
import { Member } from '../models/member.js'
import { Occurrence } from '../models/occurrence.js'
import { MAX_ATTEMPTS, nextAttemptAt } from '../models/outbox.js'
import { canSeeComment, ideaAccess } from '../policy/visibility.js'
import { MailError, mailer } from './mailer.js'
import './templates/all.js'
import { MalformedPayload, render, Withheld, type EmailKind } from './templates/index.js'

export const SEND_TIMEOUT_MS = 15_000
// A claimed row is skipped by other flushes for this long, covering the send itself.
const LEASE_MS = 2 * 60 * 1000

export type StillVisible = (
  kind: EmailKind,
  payload: Record<string, unknown>,
  personId: string,
  db: Db,
  now: Date,
) => Promise<boolean>

const checks = new Map<EmailKind, StillVisible>()

export function registerStillVisible(kind: EmailKind, fn: StillVisible): void {
  checks.set(kind, fn)
}

// Everything but sign-in links, invitations and bounce-back notes. These respect a person's
// settings, which are read when the mail is about to go, not when it was queued.
const RESPECTS_PREFERENCES: ReadonlySet<EmailKind> = new Set(['comment', 'change_of_mind', 'deleted_gift', 'digest', 'reminder', 'photo_added'])

// Work that belongs to a mail having gone out, run in the same transaction that marks it sent.
export type AfterSent = (payload: Record<string, unknown>, personId: string, db: Db, now: Date) => Promise<void>

const afterSent = new Map<EmailKind, AfterSent>()

export function registerAfterSent(kind: EmailKind, fn: AfterSent): void {
  afterSent.set(kind, fn)
}

// Transactional kinds need no recheck.
function stillVisible(...args: Parameters<StillVisible>): Promise<boolean> {
  const check = checks.get(args[0])
  return check ? check(...args) : Promise.resolve(true)
}

// Comment content is read at send time, so these payloads hold only ids:
// { ideaId } (comments add commentId). The idea must exist and be in group view for a current participant.
const ideaStillInGroupView: StillVisible = async (_kind, payload, personId, db) => {
  if (typeof payload.ideaId !== 'string' || !isUuid(payload.ideaId)) return false
  const [idea] = await db`
    select i.recipient_id, i.suggested_by, o.event_id
    from ideas i
    join occurrences o on o.id = i.occurrence_id
    join events e on e.id = o.event_id and e.deleted_at is null
    where i.id = ${payload.ideaId}`
  if (!idea) return false
  const viewer = await Member.get(idea.event_id, personId, db)
  if (!viewer?.isParticipant) return false
  const facts = await Member.ideaFacts(
    idea.event_id,
    { recipientId: idea.recipient_id, suggestedBy: idea.suggested_by },
    db,
  )
  return ideaAccess(personId, facts) === 'group'
}

// A comment's mail also needs the comment itself: still there, on that idea, and readable by this person.
registerStillVisible('comment', async (kind, payload, personId, db, now) => {
  if (typeof payload.commentId !== 'string' || !isUuid(payload.commentId)) return false
  if (!(await ideaStillInGroupView(kind, payload, personId, db, now))) return false
  const [comment] = await db`
    select author_id, idea_id from comments where id = ${payload.commentId} and deleted_at is null`
  if (!comment || comment.idea_id !== payload.ideaId) return false
  const idea = await Idea.find(comment.idea_id, db)
  const facts = idea && (await Member.ideaFacts(idea.eventId, idea, db))
  return !!facts && canSeeComment(personId, facts, comment.author_id)
})
registerStillVisible('change_of_mind', ideaStillInGroupView)

// Deleted-gift mail outlives its idea, so only the event and the giver's standing are checked.
registerStillVisible('deleted_gift', async (_kind, payload, personId, db) => {
  if (typeof payload.eventId !== 'string') return false
  const [event] = await db`select 1 from events where id = ${payload.eventId} and deleted_at is null`
  const member = event ? await Member.get(payload.eventId, personId, db) : null
  return !!member?.isParticipant
})

// A digest goes only to a current participant of a live event who still has the digest on.
registerStillVisible('digest', async (_kind, payload, personId, db) => {
  if (typeof payload.eventId !== 'string' || !isUuid(payload.eventId)) return false
  const [event, member] = await Promise.all([Event.getLive(payload.eventId, db), Member.get(payload.eventId, personId, db)])
  return !!event && !!member?.isParticipant && member.digestOn
})

// A digest that has been sent covers its window: the next one starts where this one ended. Sending is
// the only thing that moves it, so a digest that fails, or is dropped, loses nothing.
registerAfterSent('digest', async (payload, personId, db, now) => {
  const until = typeof payload.until === 'string' ? new Date(payload.until) : null
  if (!until || Number.isNaN(until.getTime()) || typeof payload.eventId !== 'string' || !isUuid(payload.eventId)) return
  await db`
    update event_members set last_digest_at = ${until}, updated_at = ${now}
    where event_id = ${payload.eventId} and person_id = ${personId}
      and (last_digest_at is null or last_digest_at < ${until})`
})

// A reminder goes to a current participant of a live event whose date has not passed.
registerStillVisible('reminder', async (_kind, payload, personId, db, now) => {
  if (typeof payload.occurrenceId !== 'string' || !isUuid(payload.occurrenceId)) return false
  const occurrence = await Occurrence.get(payload.occurrenceId, db)
  if (!occurrence || occurrence.isPast(now)) return false
  const [event, member] = await Promise.all([Event.getLive(occurrence.eventId, db), Member.get(occurrence.eventId, personId, db)])
  return !!event && !!member?.isParticipant
})

export type QueuedEmail = {
  personId: string
  kind: EmailKind
  dedupeKey: string
  payload: object
}

// Returns the new row's id, or null when the dedupe key was already queued.
export async function queueOutbox(tx: Db, e: QueuedEmail): Promise<string | null> {
  const [row] = await tx`
    insert into email_outbox (person_id, kind, dedupe_key, payload)
    values (${e.personId}, ${e.kind}, ${e.dedupeKey}, ${tx.json(e.payload as postgres.JSONValue)})
    on conflict (dedupe_key) do nothing
    returning id`
  return row ? row.id : null
}

// Queues many mails in one statement, so the time it takes doesn't grow with how many people get
// mail: that count can be hidden from whoever is waiting on the request. Returns the new rows' dedupe
// keys and ids; a key that was already queued is absent.
export async function queueOutboxBatch(tx: Db, emails: QueuedEmail[], now: Date): Promise<Map<string, string>> {
  if (emails.length === 0) return new Map()
  const rows = await tx<{ id: string; dedupe_key: string }[]>`
    insert into email_outbox (person_id, kind, dedupe_key, payload, created_at)
    select person_id, kind, dedupe_key, payload::jsonb, ${now}
    from unnest(
      ${emails.map((e) => e.personId)}::uuid[],
      ${emails.map((e) => e.kind)}::text[],
      ${emails.map((e) => e.dedupeKey)}::text[],
      ${emails.map((e) => JSON.stringify(e.payload))}::text[]
    ) as t(person_id, kind, dedupe_key, payload)
    on conflict (dedupe_key) do nothing
    returning id, dedupe_key`
  return new Map(rows.map((r) => [r.dedupe_key, r.id]))
}

type Claimed = {
  id: string
  person_id: string
  kind: EmailKind
  dedupe_key: string
  payload: Record<string, unknown>
  attempts: number
}

class SendTimeout extends Error {}

// After these the mail may be out or on its way, so the row keeps its lease and is tried again only when it expires.
const mayHaveSent = (err: unknown): boolean =>
  err instanceof SendTimeout || (err instanceof MailError && err.code === 'concurrent_idempotent_requests')

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SendTimeout(`send took longer than ${ms}ms`)), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

// Short transaction: lock unsent rows (skipping any another flush holds) and take a
// lease on them. The lease value is `now`; every later update is fenced on it. The
// transaction ends before any network send, and attempts are counted per send.
async function claim(limit: number, now: Date, ids?: string[]): Promise<Claimed[]> {
  const leaseCutoff = new Date(now.getTime() - LEASE_MS)
  return sql.begin(async (tx) => {
    const rows = await tx<Claimed[]>`
      select id, person_id, kind, dedupe_key, payload, attempts from email_outbox
      where sent_at is null and dropped_at is null and attempts < ${MAX_ATTEMPTS}
        and (claimed_at is null or claimed_at < ${leaseCutoff})
        and (next_attempt_at is null or next_attempt_at <= ${now})
        and (${ids ?? null}::uuid[] is null or id = any(${ids ?? null}::uuid[]))
      order by created_at, id
      limit ${limit}
      for update skip locked`
    if (rows.length === 0) return []
    await tx`
      update email_outbox set claimed_at = ${now}, updated_at = ${now}
      where id = any(${rows.map((r) => r.id)}::uuid[])`
    return rows
  }) as Promise<Claimed[]>
}

// Updates from a worker apply only while it still holds the lease it took.
const release = (row: Claimed, now: Date) =>
  sql`update email_outbox set claimed_at = null, updated_at = ${now}
      where id = ${row.id} and claimed_at = ${now}`.then(() => undefined)

async function sendOne(row: Claimed, now: Date, sendTimeoutMs: number): Promise<'sent' | 'dropped' | 'skipped'> {
  // Count the attempt as this row starts, and only while the lease is still ours. The next try is
  // set now, not on failure, so a function frozen mid-send waits like any other failed attempt.
  const [started] = await sql`
    update email_outbox set attempts = attempts + 1, next_attempt_at = ${nextAttemptAt(row.attempts + 1, now)}, updated_at = ${now}
    where id = ${row.id} and claimed_at = ${now} returning attempts`
  if (!started) return 'skipped'

  const [person] = await sql`select id, name, email, email_status, all_email_off from people where id = ${row.person_id}`
  // An email-change confirmation goes to the new address, which only the payload knows.
  const to = row.kind === 'email_change' && typeof row.payload.newEmail === 'string' ? row.payload.newEmail : person?.email
  const muted = !!person && RESPECTS_PREFERENCES.has(row.kind) && (person.all_email_off || person.email_status !== 'ok')
  if (!person || !to || muted || !(await stillVisible(row.kind, row.payload, row.person_id, sql, now))) {
    await sql`update email_outbox set dropped_at = ${now}, claimed_at = null, updated_at = ${now}
              where id = ${row.id} and claimed_at = ${now}`
    return 'dropped'
  }
  let email: Awaited<ReturnType<typeof render>>
  try {
    email = await render(row.kind, row.payload, { id: person.id, name: person.name, email: to }, now)
  } catch (err) {
    if (!(err instanceof Withheld)) throw err
    // A refusal on policy is ordinary; a payload nothing should have queued is worth a line.
    if (err instanceof MalformedPayload) console.warn(`email ${row.id} (${row.kind}) has a malformed payload and was dropped: ${err.message}`)
    // The person may not see this any more, so it is dropped, not retried.
    await sql`update email_outbox set dropped_at = ${now}, claimed_at = null, updated_at = ${now}
              where id = ${row.id} and claimed_at = ${now}`
    return 'dropped'
  }
  try {
    await withTimeout(mailer.send({ ...email, to, idempotencyKey: row.dedupe_key }), sendTimeoutMs)
  } catch (err) {
    // A retry renders a little differently (a new Message-ID), so the provider sees the same key
    // with a different body, which it can only say after it took the first send. Assumption: this
    // 409 means an earlier attempt was delivered, so the row is marked sent and not retried. If the
    // provider ever returns it for another reason, a mail could be lost; the warning is the trace.
    if (!(err instanceof MailError && err.code === 'invalid_idempotent_request')) throw err
    console.warn(`email ${row.id} (${row.kind}) marked sent: provider answered 409 invalid_idempotent_request, assuming an earlier attempt was delivered`)
  }
  // Marked sent together with whatever sending was for; both or neither.
  await sql.begin(async (tx) => {
    const done = await tx`update email_outbox set sent_at = ${now}, claimed_at = null, updated_at = ${now}
                          where id = ${row.id} and claimed_at = ${now} returning id`
    if (done.length > 0) await afterSent.get(row.kind)?.(row.payload, row.person_id, tx, now)
  })
  return 'sent'
}

export type FlushOptions = {
  // Only these rows.
  ids?: string[]
  // Epoch ms (Date.now()): no send starts after it. Unstarted rows are released.
  deadline?: number
  sendTimeoutMs?: number
}

// Sends unsent outbox rows that are due. A failure leaves the row unsent for a later
// flush once its wait is over, up to MAX_ATTEMPTS, and never throws. A timed-out send keeps its lease, since the
// mail may have gone out; the retry after the lease expires reuses the dedupe key
// as the provider's idempotency key.
export async function flushOutbox(
  limit: number,
  now: Date,
  opts: FlushOptions = {},
): Promise<{ sent: number; dropped: number; failed: number }> {
  const result = { sent: 0, dropped: 0, failed: 0 }
  const { deadline = Infinity, sendTimeoutMs = SEND_TIMEOUT_MS } = opts
  const claimedAt = Date.now()
  for (const row of await claim(limit, now, opts.ids)) {
    // Too late to start, or the lease may be about to expire: hand the row back.
    const leaseLeft = LEASE_MS - (Date.now() - claimedAt)
    if (Date.now() >= deadline || leaseLeft <= sendTimeoutMs) {
      await release(row, now).catch(() => {})
      continue
    }
    try {
      const outcome = await sendOne(row, now, sendTimeoutMs)
      if (outcome !== 'skipped') result[outcome]++
    } catch (err) {
      result.failed++
      const [after] = await sql`select attempts from email_outbox where id = ${row.id}`.catch(() => [])
      const gaveUp = after?.attempts >= MAX_ATTEMPTS
      console.error(
        `email ${row.id} (${row.kind}) not sent${gaveUp ? `, giving up after ${MAX_ATTEMPTS} attempts` : ''}:`,
        err,
      )
      if (!mayHaveSent(err)) await release(row, now).catch(() => {})
    }
  }
  return result
}
