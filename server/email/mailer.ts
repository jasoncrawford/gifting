import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Resend } from 'resend'
import { sql } from '../db.js'
import { env } from '../env.js'

export type OutgoingMail = {
  to: string
  from: string
  replyTo?: string
  subject: string
  html: string
  text: string
  headers?: Record<string, string>
  // Lets the provider collapse a retry of a send whose outcome we never learned.
  idempotencyKey?: string
}
export type SentMail = OutgoingMail & { id: string; sentAt: string }

// A send the provider refused, with the provider's own name for why (Resend's error name).
export class MailError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message)
  }
}

type Sender = (m: OutgoingMail) => Promise<{ id: string }>

let override: Sender | null = null
// Tests swap the sender, for example to make sends fail. Pass null to restore.
export function setMailerForTest(fn: Sender | null): void {
  override = fn
}

function mailDir(): string {
  // path.resolve('') is the working directory, which clearTestMail must never delete.
  if (!env.MAIL_FILE_DIR) throw new Error('MAIL_FILE_DIR is required when MAIL_DRIVER=file')
  return path.resolve(env.MAIL_FILE_DIR)
}

async function sendToFile(m: OutgoingMail): Promise<{ id: string }> {
  await mkdir(mailDir(), { recursive: true })
  const id = randomUUID()
  const { idempotencyKey: _key, ...message } = m
  const sent: SentMail = { ...message, id, sentAt: new Date().toISOString() }
  // One JSON file per message; the sequence prefix keeps them in send order.
  const name = `${process.hrtime.bigint().toString().padStart(24, '0')}-${id}.json`
  // Written under a name readTestMail skips, then renamed: a rename within one folder is
  // atomic, so a reader in another process never sees a half-written message.
  const file = path.join(mailDir(), name)
  await writeFile(`${file}.tmp`, JSON.stringify(sent, null, 2))
  try {
    await rename(`${file}.tmp`, file)
  } catch (err) {
    // clearTestMail deleted the file mid-write. The send still succeeded; its message was cleared.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  return { id }
}

async function sendWithResend(m: OutgoingMail): Promise<{ id: string }> {
  if (!env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is required when MAIL_DRIVER=resend')
  const { data, error } = await new Resend(env.RESEND_API_KEY).emails.send(
    {
      from: m.from,
      to: m.to,
      replyTo: m.replyTo,
      subject: m.subject,
      html: m.html,
      text: m.text,
      headers: m.headers,
    },
    m.idempotencyKey ? { idempotencyKey: m.idempotencyKey } : undefined,
  )
  if (error || !data) throw new MailError(`Resend send failed: ${error?.message ?? 'no response'}`, error?.name)
  return { id: data.id }
}

type Mailbox = { send: Sender; read: () => Promise<SentMail[]>; clear: () => Promise<void> }

// Kept in a table, for a preview deploy (MAIL_DRIVER=database): Vercel has no disk that two requests share.
export const databaseMailbox: Mailbox = {
  async send(m) {
    const { idempotencyKey: _key, ...message } = m
    const [row] = await sql`insert into review_mail (message) values (${sql.json(message)}) returning id`
    return { id: row.id }
  },
  async read() {
    const rows = await sql`select id, message, sent_at from review_mail order by sent_at, id`
    return rows.map((r) => ({ ...(r.message as OutgoingMail), id: r.id, sentAt: new Date(r.sent_at).toISOString() }))
  },
  async clear() {
    await sql`delete from review_mail`
  },
}

const fileMailbox: Mailbox = { send: sendToFile, read: readFileMail, clear: clearFileMail }

function mailbox(): Mailbox {
  if (env.MAIL_DRIVER === 'database') return databaseMailbox
  return fileMailbox
}

export const mailer = {
  send(m: OutgoingMail): Promise<{ id: string }> {
    if (override) return override(m)
    return env.MAIL_DRIVER === 'resend' ? sendWithResend(m) : mailbox().send(m)
  },
}

// The mail kept instead of sent, oldest first.
export function readTestMail(): Promise<SentMail[]> {
  return mailbox().read()
}

export function clearTestMail(): Promise<void> {
  return mailbox().clear()
}

async function readFileMail(): Promise<SentMail[]> {
  let names: string[]
  const dir = mailDir()
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith('.json')).sort()
  } catch {
    return []
  }
  return Promise.all(names.map(async (n) => JSON.parse(await readFile(path.join(mailDir(), n), 'utf8')) as SentMail))
}

// Removes the files, not the directory: a background send can write into it at any moment,
// and removing a directory while a file is being added fails with ENOTEMPTY.
async function clearFileMail(): Promise<void> {
  const dir = mailDir()
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  // force: a file removed by a concurrent writer or clear is not an error.
  await Promise.all(names.map((n) => rm(path.join(dir, n), { force: true })))
}
