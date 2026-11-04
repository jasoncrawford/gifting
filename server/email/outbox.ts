import type postgres from 'postgres'
import { sql, type Db } from '../db.js'
import { Member } from '../models/member.js'
import { ideaAccess } from '../policy/visibility.js'
import { mailer } from './mailer.js'
import { render, type EmailKind } from './templates/index.js'

export const MAX_ATTEMPTS = 5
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

// Transactional kinds need no recheck.
function stillVisible(...args: Parameters<StillVisible>): Promise<boolean> {
  const check = checks.get(args[0])
  return check ? check(...args) : Promise.resolve(true)
}

// Comment content is read at send time, so these payloads hold only ids:
// { ideaId }. The idea must exist and be in group view for a current participant.
const ideaStillInGroupView: StillVisible = async (_kind, payload, personId, db) => {
  if (typeof payload.ideaId !== 'string') return false
  const [idea] = await db`
    select i.recipient_id, i.suggested_by, o.event_id
    from ideas i
    join occurrences o on o.id = i.occurrence_id
    join events e on e.id = o.event_id and e.deleted_at is null
    where i.id = ${payload.ideaId}`
  if (!idea) return false
  const viewer = await Member.get(idea.event_id, personId, db)
  if (!viewer?.isParticipant) return false
  const recipient = await Member.get(idea.event_id, idea.recipient_id, db)
  const access = ideaAccess(personId, {
    recipientId: idea.recipient_id,
    suggestedBy: idea.suggested_by,
    recipientActive: !!recipient && recipient.getsGifts && recipient.removedAt === null,
  })
  return access === 'group'
}
registerStillVisible('comment', ideaStillInGroupView)
registerStillVisible('change_of_mind', ideaStillInGroupView)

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

type Claimed = { id: string; person_id: string; kind: EmailKind; payload: Record<string, unknown> }

// Short transaction: lock unsent rows (skipping any another flush holds), count the
// attempt and take a lease. The transaction ends before any network send.
async function claim(limit: number, now: Date, ids?: string[]): Promise<Claimed[]> {
  const leaseCutoff = new Date(now.getTime() - LEASE_MS)
  return sql.begin(async (tx) => {
    const rows = await tx<Claimed[]>`
      select id, person_id, kind, payload from email_outbox
      where sent_at is null and dropped_at is null and attempts < ${MAX_ATTEMPTS}
        and (claimed_at is null or claimed_at < ${leaseCutoff})
        and (${ids ?? null}::uuid[] is null or id = any(${ids ?? null}::uuid[]))
      order by created_at, id
      limit ${limit}
      for update skip locked`
    if (rows.length === 0) return []
    await tx`
      update email_outbox
      set attempts = attempts + 1, claimed_at = ${now}, updated_at = ${now}
      where id = any(${rows.map((r) => r.id)}::uuid[])`
    return rows
  }) as Promise<Claimed[]>
}

async function sendOne(row: Claimed, now: Date): Promise<'sent' | 'dropped'> {
  const [person] = await sql`select id, name, email from people where id = ${row.person_id}`
  if (!person?.email || !(await stillVisible(row.kind, row.payload, row.person_id, sql, now))) {
    await sql`update email_outbox set dropped_at = ${now}, claimed_at = null where id = ${row.id}`
    return 'dropped'
  }
  const email = await render(row.kind, row.payload, { id: person.id, name: person.name, email: person.email }, now)
  await mailer.send({ ...email, to: person.email })
  await sql`update email_outbox set sent_at = ${now}, claimed_at = null where id = ${row.id}`
  return 'sent'
}

// Sends unsent outbox rows (or just `ids`). A failure leaves the row unsent for
// the next flush, up to MAX_ATTEMPTS, and never throws.
export async function flushOutbox(limit: number, now: Date, ids?: string[]): Promise<{ sent: number; dropped: number; failed: number }> {
  const result = { sent: 0, dropped: 0, failed: 0 }
  for (const row of await claim(limit, now, ids)) {
    try {
      result[await sendOne(row, now)]++
    } catch (err) {
      result.failed++
      console.error(`email ${row.id} (${row.kind}) not sent:`, err)
      await sql`update email_outbox set claimed_at = null where id = ${row.id}`.catch(() => {})
    }
  }
  return result
}
