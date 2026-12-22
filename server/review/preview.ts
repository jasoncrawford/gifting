import { Hono } from 'hono'
import { previewProblems } from './guard.js'
import { createHub } from './hub.js'

type Source = Record<string, string | undefined>

// The review hub for a Vercel preview, to mount at /api/review, or null where REVIEW_DB_REF isn't set (production
// never sets it). Set anywhere unsafe, it answers only with what's wrong, so a mistake shows rather than hides.
export function previewReview(source: Source): Hono | null {
  if (!source.REVIEW_DB_REF) return null
  const problems = previewProblems(source)
  if (problems.length === 0) return createHub({ kind: 'preview' })
  console.error(`The review hub is off: ${problems.join('; ')}`)
  return new Hono().all('*', (c) => c.text(`The review hub is off:\n- ${problems.join('\n- ')}\n`, 503))
}
