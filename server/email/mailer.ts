import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Resend } from 'resend'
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

export const mailer = {
  send(m: OutgoingMail): Promise<{ id: string }> {
    if (override) return override(m)
    return env.MAIL_DRIVER === 'resend' ? sendWithResend(m) : sendToFile(m)
  },
}

export async function readTestMail(): Promise<SentMail[]> {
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
export async function clearTestMail(): Promise<void> {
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
