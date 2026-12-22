import { createHash, randomUUID } from 'node:crypto'
import { Resend } from 'resend'
import { scrubLeavesToken, scrubTokenLinks } from '../auth/token-links.js'
import { env } from '../env.js'
import { HttpError } from '../http.js'
import { toSrgb } from '../images.js'
import { mutate, type MutationCtx } from '../mutate.js'
import { UNIQUE_VIOLATION } from '../db.js'
import { Comment, cleanBody, IMAGES_MAX, IMAGE_BUCKET, type VerifiedImage } from '../models/comment.js'
import { Event } from '../models/event.js'
import { Idea } from '../models/idea.js'
import { Member } from '../models/member.js'
import { Occurrence } from '../models/occurrence.js'
import { Person } from '../models/person.js'
import { RateLimit } from '../models/rate-limit.js'
import { ReplyToken, type ReplyTokenRow } from '../models/reply-token.js'
import { removeObjects } from '../storage.js'
import { service } from '../supabase.js'
import { parseAddresses, parseSender } from './address.js'
import { ReplyTooLong, cidKey, readReply, visibleCids } from './parse-reply.js'

// Reply by email: a message sent to reply+<token>@<mail domain> becomes a comment. Anyone on the
// internet can send mail to that address, so every step here assumes the sender is a stranger
// until the From address, the token and the person's access to the idea all agree.

export const PHOTO_MAX_BYTES = 10 * 1024 * 1024
// Inline images smaller than this are taken to be signature logos.
export const LOGO_MAX_BYTES = 10 * 1024
const POSTS_PER_PERSON_PER_HOUR = 30
const NOTES_PER_PERSON_PER_HOUR = 10
const FORGED_NOTES_PER_PERSON_PER_HOUR = 3
const HOUR_SECONDS = 3600
const TOKENS_LOOKED_UP = 5
const API_TIMEOUT_MS = 8000
const DOWNLOAD_TIMEOUT_MS = 15_000
// All the photos in one reply share this much time, so ten slow ones can't hold the webhook open.
const PHOTO_BUDGET_MS = 10_000

export type ReceivedEmail = {
  from: string
  to: string[]
  cc: string[]
  text: string | null
  html: string | null
  // Every header Resend kept, by its own spelling.
  headers: Record<string, string> | null
  // Resend's own SPF, DKIM and DMARC results: pass, fail, gray, processing_failed or unknown. They
  // come from the receiving server, unlike any header, which the sender writes. Not in the SDK's types.
  authentication: unknown
}

export type ReceivedAttachment = {
  id: string
  filename: string | null
  // As the sender's mail app declared it; the bytes decide what the file really is.
  contentType: string
  disposition: string | null
  contentId: string | null
  // Null when the provider didn't say.
  size: number | null
  // At most PHOTO_MAX_BYTES + 1 bytes are ever returned, so a huge file can't fill memory.
  download(): Promise<Uint8Array>
}

export type InboundDeps = {
  fetchEmail(emailId: string): Promise<ReceivedEmail>
  fetchAttachments(emailId: string): Promise<ReceivedAttachment[]>
  now: Date
  photoBudgetMs?: number
}

// What happened to a message, for the tests and the log. Never anything the sender wrote.
export type Outcome = `posted` | `dropped:${string}` | `noted:${string}`

type NoteReason =
  | 'revoked' | 'idea_deleted' | 'sender_mismatch' | 'no_access' | 'empty' | 'files_skipped' | 'digest_reply' | 'too_long' | 'closed' | 'rate_limited'

type EventData = { emailId: string; messageId: string; from: string; to: string[]; cc: string[]; attachmentCount: number }

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

// The webhook payload as Resend documents it for email.received: metadata only.
function readEvent(event: unknown): EventData | null {
  const data = (event as { data?: Record<string, unknown> } | null)?.data
  if (!data || typeof data.email_id !== 'string' || !data.email_id) return null
  const messageId = typeof data.message_id === 'string' && data.message_id.trim() ? data.message_id.trim() : data.email_id
  return {
    emailId: data.email_id,
    messageId: messageId.replace(/\u0000/g, '').slice(0, 500),
    from: typeof data.from === 'string' ? data.from : '',
    to: strings(data.to),
    cc: strings(data.cc),
    attachmentCount: Array.isArray(data.attachments) ? data.attachments.length : 0,
  }
}

// reply+<token>@<our mail domain>, anywhere in To or Cc, in any case and with or without a display name.
function tokensIn(addresses: string[]): string[] {
  const domain = env.MAIL_DOMAIN.toLowerCase()
  const found: string[] = []
  for (const value of addresses) {
    for (const address of parseAddresses(value) ?? []) {
      const m = /^reply\+([0-9a-f]{40})@(.+)$/.exec(address)
      if (m && m[2] === domain && !found.includes(m[1])) found.push(m[1])
    }
  }
  return found.slice(0, TOKENS_LOOKED_UP)
}

// Of the tokens on a message, the one held by whoever claims to have written it, since a reply-all
// can carry other people's. The claim is only a preference here; the sender check comes later.
async function chooseToken(candidates: string[], claimedFrom: string): Promise<ReplyTokenRow | null> {
  const rows: ReplyTokenRow[] = []
  for (const candidate of candidates) {
    const row = await ReplyToken.find(candidate)
    if (row) rows.push(row)
  }
  const sender = parseSender(claimedFrom)
  if (rows.length < 2 || !sender) return rows[0] ?? null
  const owners = new Map((await Person.getMany(rows.map((r) => r.personId))).map((p) => [p.id, p]))
  const theirs = rows.filter((r) => owners.get(r.personId)?.email?.toLowerCase() === sender)
  return theirs.find((r) => !r.revokedAt) ?? theirs[0] ?? rows[0]
}

// By lowercase name. A header repeated, as an array or under two spellings, keeps every value, so
// that reading it as one address fails rather than picking whichever came last.
function headerMap(headers: Record<string, string> | null): Map<string, string> {
  const map = new Map<string, string>()
  for (const [name, value] of Object.entries(headers ?? {})) {
    const key = name.toLowerCase()
    const text = Array.isArray(value) ? value.join('; ') : String(value)
    map.set(key, map.has(key) ? `${map.get(key)}; ${text}` : text)
  }
  return map
}

// Auto-replies, bulk mail and bounces get no answer at all, so two machines can't write to each other forever.
function isAutomatic(h: Map<string, string>): boolean {
  const auto = h.get('auto-submitted')
  if (auto !== undefined && auto.split(';')[0].trim().toLowerCase() !== 'no') return true
  if (/^(bulk|auto_reply|list|junk)$/i.test(h.get('precedence')?.trim() ?? '')) return true
  const path = h.get('return-path')
  return path !== undefined && /^(<\s*>)?$/.test(path.trim())
}

const sameOrganization = (a: string, b: string): boolean => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`)

let missingAuthentication = 0

// Whether the receiving server vouched for the From address. From is only a claim: anyone can type
// any address there. No result at all refuses the mail and is counted in the log, so that a change
// in the provider's response can't quietly turn this check off.
//
// A DMARC failure, in any case, always refuses, since a forger can pass DKIM or SPF for their own
// domain. Any other DMARC result that isn't a pass falls to DKIM or aligned SPF. That is meant for
// domains with no policy, so a forger needs a stolen token and a target domain with no DMARC; Gmail,
// Outlook and iCloud addresses are protected. T22 must check what processing_failed and unknown mean
// for a domain that has a policy, what Resend's dkim value means (aligned to From, or any valid
// signature), and whether the sender can set the Return-Path that Resend reports.
function vouchedFor(authentication: unknown, fromDomain: string, h: Map<string, string>): boolean {
  const results = (authentication && typeof authentication === 'object' ? authentication : {}) as Record<string, unknown>
  if (!('dmarc' in results || 'dkim' in results || 'spf' in results)) {
    missingAuthentication += 1
    console.warn(`inbound: received email has no authentication results, refused (${missingAuthentication} since start)`)
    return false
  }
  if (typeof results.dmarc === 'string' && results.dmarc.toLowerCase() === 'fail') return false
  if (results.dmarc === 'pass' || results.dkim === 'pass') return true
  if (results.spf !== 'pass') return false
  // SPF speaks for the Return-Path's domain, so it says nothing about From unless they line up.
  const path = parseSender(h.get('return-path') ?? '')
  return !!path && sameOrganization(path.split('@')[1], fromDomain)
}

// The real type of a file, from its first bytes. Whatever the sender's mail app declared is ignored.
function sniffImage(bytes: Uint8Array): string | null {
  const at = (i: number, ...v: number[]) => v.every((b, k) => bytes[i + k] === b)
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif'
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp'
  return null
}

const EXTENSION: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }

type Saved = { images: VerifiedImage[]; skipped: string[]; extra: number }

// Null once `ms` has passed. The work carries on unwatched; nothing waits for it.
async function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout
  const late = new Promise<null>((done) => {
    timer = setTimeout(() => done(null), Math.max(ms, 0))
  })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

// Mail apps declare pictures loosely (image/jpg, image/x-png, application/octet-stream), so anything
// that might be one is fetched and its bytes decide.
function mayBeImage(contentType: string): boolean {
  const declared = contentType.split(';')[0].trim().toLowerCase()
  return declared === '' || declared.startsWith('image/') || declared.endsWith('/octet-stream')
}

// Saves the photos in a reply to storage, ready for Comment.post. Non-images, disguised files, oversized
// ones and any past the time budget are named for the note; signature logos, pictures that belong to
// the quote and photos past the limit are not saved. Gmail gives plain attachments a content id too,
// so only one that isn't marked as an attachment counts as inline. `shown` holds the content ids the
// reply itself displays. `uploaded` collects the paths as they are written, so a caller can remove
// them if posting fails.
async function savePhotos(
  files: ReceivedAttachment[],
  ideaId: string,
  personId: string,
  uploaded: string[],
  shown: Set<string>,
  budgetMs: number,
): Promise<Saved> {
  const saved: Saved = { images: [], skipped: [], extra: 0 }
  const deadline = performance.now() + budgetMs
  const left = () => deadline - performance.now()
  for (const file of files) {
    const label = file.filename?.trim() || 'Unnamed file'
    const disposition = file.disposition?.toLowerCase() ?? null
    const inline = disposition === 'inline' || (disposition === null && !!file.contentId)
    if (!mayBeImage(file.contentType)) {
      saved.skipped.push(label)
      continue
    }
    if (file.size !== null && file.size > PHOTO_MAX_BYTES) {
      saved.skipped.push(label)
      continue
    }
    if (inline && file.size !== null && file.size < LOGO_MAX_BYTES) continue
    if (inline && file.contentId && !shown.has(cidKey(file.contentId))) continue
    if (saved.images.length >= IMAGES_MAX) {
      saved.extra += 1
      continue
    }
    const bytes = left() > 0 ? await within(file.download(), left()) : null
    if (!bytes) {
      saved.skipped.push(label)
      continue
    }
    const type = bytes.length <= PHOTO_MAX_BYTES ? sniffImage(bytes) : null
    if (!type) {
      saved.skipped.push(label)
      continue
    }
    if (inline && bytes.length < LOGO_MAX_BYTES) continue
    const path = `${ideaId}/${personId}/${randomUUID()}.${EXTENSION[type]}`
    const result = await within(service.storage.from(IMAGE_BUCKET).upload(path, (await toSrgb(bytes, type)) ?? bytes, { contentType: type }), left())
    if (!result) {
      saved.skipped.push(label)
      // In case it arrives after all. If it lands later than this, it is an unused object and no more.
      removeObjects(IMAGE_BUCKET, [path]).catch(() => undefined)
      continue
    }
    if (result.error) throw new Error(`photo upload failed: ${result.error.message}`)
    uploaded.push(path)
    saved.images.push({ path, contentType: type })
  }
  return saved
}

// Queues a bounce-back note to the token's owner, who has been confirmed as the sender, or, for
// sender_mismatch, who has not and who is told only that something was refused. Notes never go to
// the address that wrote in. The dedupe key means a retried delivery can't repeat a note, and the
// limits mean a flood of mail can't become a flood of notes.
async function queueNote(
  ctx: MutationCtx,
  owner: Person,
  reason: NoteReason,
  messageId: string,
  payload: Record<string, unknown> = {},
): Promise<void> {
  // The sender chooses the Message-ID, and this key becomes the provider's idempotency key, so it is
  // hashed to a known size, and scoped so a message sent to one person can't use up another's note.
  const hash = createHash('sha256').update(messageId).digest('hex')
  const dedupeKey = `bounce:${owner.id}:${hash}:${reason}`
  if ((await ctx.tx`select 1 from email_outbox where dedupe_key = ${dedupeKey}`).length > 0) return
  // Forged mail is counted on its own first, so it can't use up the notes a real reply is owed.
  if (reason === 'sender_mismatch') {
    if (!(await RateLimit.hit(`inbound-forged:${owner.id}`, FORGED_NOTES_PER_PERSON_PER_HOUR, HOUR_SECONDS, ctx.now, ctx.tx))) return
  }
  if (!(await RateLimit.hit(`inbound-note:${owner.id}`, NOTES_PER_PERSON_PER_HOUR, HOUR_SECONDS, ctx.now, ctx.tx))) return
  await ctx.queueEmail({ personId: owner.id, kind: 'bounce_back', dedupeKey, payload: { reason, ...payload }, sendNow: true })
}

async function note(
  owner: Person,
  reason: NoteReason,
  messageId: string,
  now: Date,
  payload: Record<string, unknown> = {},
): Promise<Outcome> {
  await mutate((ctx) => queueNote(ctx, owner, reason, messageId, payload), { now })
  return `noted:${reason}`
}

// Whether "that idea was deleted" is news this person may have. Someone who has left, or whose event
// has gone, is told only that they can't comment there.
async function stillTakesPart(token: ReplyTokenRow, owner: Person): Promise<boolean> {
  if (!token.eventId || !(await Event.getLive(token.eventId))) return false
  return (await Member.current(token.eventId)).some((m) => m.personId === owner.id && m.isParticipant)
}

// The pipeline from the spec's "Reply by email", in order. Rejections answer normally (the caller
// replies 200, so the provider doesn't retry them); a real failure, such as the database being
// down, throws so that the provider tries again. Retrying is safe: a person posts a message once,
// because of the unique index on author and Message-ID, and a note is queued once, by its dedupe key.
export async function processInbound(event: unknown, deps: InboundDeps): Promise<Outcome> {
  const data = readEvent(event)
  if (!data) return 'dropped:malformed'
  const { now } = deps

  // 1. Find the token. An unknown one is dropped without a word: answering strangers is backscatter.
  const token = await chooseToken(tokensIn([...data.to, ...data.cc]), data.from)
  if (!token) return 'dropped:no_token'

  // 2. Duplicates, per person, since anyone can send mail with someone else's Message-ID. The check
  // here only saves work; the unique index is what guarantees it.
  if (await Comment.existsForEmail(token.personId, data.messageId)) return 'dropped:duplicate'

  const email = await deps.fetchEmail(data.emailId)
  const headers = headerMap(email.headers)

  // 3. Auto-replies.
  if (isAutomatic(headers)) return 'dropped:automatic'

  const owner = await Person.get(token.personId)
  if (!owner || owner.deletedAt || !owner.email) return 'dropped:no_owner'
  const idea = token.ideaId ? await Idea.find(token.ideaId) : null

  // 4. The sender must be the token's person, and the receiving server must vouch for that. Having
  // the token is not enough: a forwarded email carries it, and would let the forwardee post as
  // someone else. The note goes to the owner, and only when the token could have posted and their
  // mail is working, so that a stranger can't use it to write to someone who stopped our mail.
  const sender = parseSender(email.from || data.from)
  const fromHeader = headers.get('from')
  const verified =
    sender !== null &&
    sender === owner.email.toLowerCase() &&
    (fromHeader === undefined || parseSender(fromHeader) === sender) &&
    vouchedFor(email.authentication, sender.split('@')[1], headers)
  if (!verified) {
    if (token.revokedAt || (token.kind === 'idea' && !idea)) return 'dropped:dead_token'
    if (owner.emailStatus !== 'ok' || owner.allEmailOff) return 'dropped:sender_mismatch'
    return note(owner, 'sender_mismatch', data.messageId, now)
  }

  // From here the sender is the owner, so notes may say what went wrong. These come after the check
  // and not before, so that a stranger holding a dead token can't make us write to its owner.
  // A merge revokes the addresses of ideas now hidden from the person, so a revoked token says
  // nothing about what they can see. Only someone who can still see the idea hears they can comment.
  if (token.revokedAt) {
    if (!idea || !(await Idea.resolve(owner, idea.id))) return note(owner, 'no_access', data.messageId, now)
    return note(owner, 'revoked', data.messageId, now, { ideaId: idea.id })
  }
  if (token.kind === 'digest') return note(owner, 'digest_reply', data.messageId, now)
  if (!idea) return note(owner, (await stillTakesPart(token, owner)) ? 'idea_deleted' : 'no_access', data.messageId, now)

  // 5. Still a participant, and the idea still visible to them. The note gives no title.
  if (!(await Idea.resolve(owner, idea.id))) return note(owner, 'no_access', data.messageId, now)
  const occurrence = await Occurrence.get(idea.occurrenceId)
  if (occurrence?.isPast(now)) return note(owner, 'closed', data.messageId, now)

  // 6. What the sender wrote. Too long is refused, as it is on the web, not cut short.
  let read: string
  try {
    read = readReply({ text: email.text, html: email.html })
    cleanBody(read)
  } catch (err) {
    if (err instanceof ReplyTooLong || err instanceof HttpError) return note(owner, 'too_long', data.messageId, now, { ideaId: idea.id })
    throw err
  }

  // A real token the scrub didn't recognise, as when a line break split the link: a mail app or a
  // person has mangled this, so none of the message is posted, photos included.
  if (await scrubLeavesToken(read)) return note(owner, 'empty', data.messageId, now, { ideaId: idea.id })
  const body = scrubTokenLinks(read)

  // 7. Photos.
  const uploaded: string[] = []
  try {
    const files = data.attachmentCount > 0 ? await deps.fetchAttachments(data.emailId) : []
    const { images, skipped, extra } = await savePhotos(
      files, idea.id, owner.id, uploaded, visibleCids(email.html), deps.photoBudgetMs ?? PHOTO_BUDGET_MS,
    )
    if (body === '' && images.length === 0) {
      return await note(owner, 'empty', data.messageId, now, { ideaId: idea.id, ...(skipped.length > 0 ? { skipped } : {}) })
    }

    // 8. The hourly cap, and one note about it however many replies go over, then the post. Mentions
    // in email are never tags: taggedIds stays empty and @name stays text. Counting in this
    // transaction means a post that fails, and is delivered again, counts once.
    const outcome = await mutate<Outcome>(async (ctx) => {
      if (!(await RateLimit.hit(`inbound-post:${owner.id}`, POSTS_PER_PERSON_PER_HOUR, HOUR_SECONDS, ctx.now, ctx.tx))) {
        if (!(await RateLimit.hit(`inbound-post-capped:${owner.id}`, 1, HOUR_SECONDS, ctx.now, ctx.tx))) return 'dropped:rate_limited'
        await queueNote(ctx, owner, 'rate_limited', data.messageId, { ideaId: idea.id })
        return 'noted:rate_limited'
      }
      await Comment.post(ctx, {
        idea, author: owner, body, images, taggedIds: [], source: 'email', emailMessageId: data.messageId,
      })
      if (skipped.length > 0 || extra > 0) {
        await queueNote(ctx, owner, 'files_skipped', data.messageId, {
          ideaId: idea.id, ...(skipped.length > 0 ? { skipped } : {}), ...(extra > 0 ? { extraPhotos: extra } : {}),
        })
      }
      return 'posted'
    }, { now })
    if (outcome !== 'posted') await removeObjects(IMAGE_BUCKET, uploaded)
    return outcome
  } catch (err) {
    await removeObjects(IMAGE_BUCKET, uploaded)
    const pg = err as { code?: string; constraint_name?: string }
    // Another delivery of the same message won the race: one comment, no error.
    if (pg.code === UNIQUE_VIOLATION && pg.constraint_name === 'comments_author_email_message_id_key') return 'dropped:duplicate'
    // Access was lost between the check and the post.
    if (err instanceof HttpError && err.status === 404) return note(owner, 'no_access', data.messageId, now)
    throw err
  }
}

// --- Resend ---

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms}ms`)), ms)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

function resend(): Resend {
  if (!env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is required to read received mail')
  return new Resend(env.RESEND_API_KEY)
}

// Reads at most PHOTO_MAX_BYTES + 1 bytes: one past the limit is enough to tell the file is too big.
async function downloadCapped(url: string): Promise<Uint8Array> {
  if (new URL(url).protocol !== 'https:') throw new Error('attachment link is not https')
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  if (!res.ok || !res.body) throw new Error(`attachment download failed: ${res.status}`)
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = res.body.getReader()
  while (total <= PHOTO_MAX_BYTES) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.length
  }
  await reader.cancel().catch(() => undefined)
  return Buffer.concat(chunks).subarray(0, PHOTO_MAX_BYTES + 1)
}

// Thin wrappers over Resend's Received Emails and Attachments APIs, which processInbound is
// tested without. Errors name the call and the provider's error, never the message.
export function resendFetchers(): Pick<InboundDeps, 'fetchEmail' | 'fetchAttachments'> {
  return {
    async fetchEmail(emailId) {
      // 'cid' keeps inline pictures as references instead of inlining them into the html as data.
      const { data, error } = await withTimeout(resend().emails.receiving.get(emailId, { html_format: 'cid' }), API_TIMEOUT_MS, 'receiving.get')
      if (error || !data) throw new Error(`Resend receiving.get failed: ${error?.name ?? 'no data'}`)
      const { authentication } = data as unknown as { authentication?: unknown }
      return {
        from: data.from, to: data.to ?? [], cc: data.cc ?? [], text: data.text, html: data.html, headers: data.headers,
        authentication: authentication ?? null,
      }
    },
    async fetchAttachments(emailId) {
      const { data, error } = await withTimeout(
        resend().emails.receiving.attachments.list({ emailId, limit: 100 }),
        API_TIMEOUT_MS,
        'receiving.attachments.list',
      )
      if (error || !data) throw new Error(`Resend attachments.list failed: ${error?.name ?? 'no data'}`)
      return data.data.map((a) => ({
        id: a.id,
        filename: a.filename ?? null,
        contentType: a.content_type,
        disposition: a.content_disposition,
        contentId: a.content_id ?? null,
        size: typeof a.size === 'number' ? a.size : null,
        download: () => downloadCapped(a.download_url),
      }))
    },
  }
}
