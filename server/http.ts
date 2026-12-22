import type { Context } from 'hono'

// Hidden and nonexistent things answer with this one body, so nothing tells them apart.
export const NOT_FOUND_BODY = { error: 'not_found' }
export function notFound(c: Context) {
  return c.json(NOT_FOUND_BODY, 404)
}

export const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const UUID = new RegExp(`^${UUID_PATTERN}$`)
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)

export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 429,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body.error ?? status))
  }
}

// The browser's token for one draft, so sending the draft twice makes one thing. It may be left out.
export function parseClientToken(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (!isUuid(value)) throw badRequest('Something went wrong. Try again.')
  return value
}

export async function readJson(c: Context): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => null)
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(400, { error: 'Send a JSON object.' })
  }
  return body as Record<string, unknown>
}

export function clientIp(c: Context): string {
  return c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
export function parseEmail(value: unknown): string {
  if (typeof value !== 'string' || value.length > 254 || /[\u0000-\u001f\u007f-\u009f]/.test(value) || !EMAIL.test(value.trim())) {
    throw new HttpError(400, { error: 'Enter a valid email address.' })
  }
  return value.trim()
}

export const badRequest = (error: string) => new HttpError(400, { error })
export const hiddenError = () => new HttpError(404, NOT_FOUND_BODY)

// A write to a finished occasion. Callers check access first, so only someone who could see the
// thing is told, and a hidden one still answers as an unknown id.
export const closedError = () => new HttpError(409, { error: "This occasion has passed, so it can't be changed." })
