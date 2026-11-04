import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises'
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
}
export type SentMail = OutgoingMail & { id: string; sentAt: string }

type Sender = (m: OutgoingMail) => Promise<{ id: string }>

let override: Sender | null = null
// Tests swap the sender, for example to make sends fail. Pass null to restore.
export function setMailerForTest(fn: Sender | null): void {
  override = fn
}

const mailDir = () => path.resolve(env.MAIL_FILE_DIR)

async function sendToFile(m: OutgoingMail): Promise<{ id: string }> {
  if (!env.MAIL_FILE_DIR) throw new Error('MAIL_FILE_DIR is required when MAIL_DRIVER=file')
  await mkdir(mailDir(), { recursive: true })
  const id = randomUUID()
  const sent: SentMail = { ...m, id, sentAt: new Date().toISOString() }
  // One JSON file per message; the sequence prefix keeps them in send order.
  const name = `${process.hrtime.bigint().toString().padStart(24, '0')}-${id}.json`
  await appendFile(path.join(mailDir(), name), JSON.stringify(sent, null, 2))
  return { id }
}

async function sendWithResend(m: OutgoingMail): Promise<{ id: string }> {
  if (!env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is required when MAIL_DRIVER=resend')
  const { data, error } = await new Resend(env.RESEND_API_KEY).emails.send({
    from: m.from,
    to: m.to,
    replyTo: m.replyTo,
    subject: m.subject,
    html: m.html,
    text: m.text,
    headers: m.headers,
  })
  if (error || !data) throw new Error(`Resend send failed: ${error?.message ?? 'no response'}`)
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
  try {
    names = (await readdir(mailDir())).filter((n) => n.endsWith('.json')).sort()
  } catch {
    return []
  }
  return Promise.all(names.map(async (n) => JSON.parse(await readFile(path.join(mailDir(), n), 'utf8')) as SentMail))
}

export async function clearTestMail(): Promise<void> {
  await rm(mailDir(), { recursive: true, force: true })
}
