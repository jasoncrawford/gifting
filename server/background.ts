import { waitUntil } from '@vercel/functions'

const pending = new Set<Promise<unknown>>()

// Runs work after the response is sent. On Vercel, waitUntil keeps the function
// alive for it. Used for sign-in mail, so a send's duration can't reveal whether
// an address has an account.
export function afterResponse(work: Promise<unknown>): void {
  const task = work.catch((err) => console.error('background task failed:', err))
  pending.add(task)
  void task.finally(() => pending.delete(task))
  waitUntil(task)
}

// Tests await this before reading mail.
export async function backgroundSettled(): Promise<void> {
  while (pending.size > 0) await Promise.all([...pending])
}

// Answers no sooner than `ms` after the call, so quick and slow branches look alike.
export async function atLeast<T>(ms: number, work: () => Promise<T>): Promise<T> {
  const start = Date.now()
  try {
    return await work()
  } finally {
    const left = ms - (Date.now() - start)
    if (left > 0) await new Promise((r) => setTimeout(r, left))
  }
}
