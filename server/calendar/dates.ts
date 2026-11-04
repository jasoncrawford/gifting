// Calendar dates are 'YYYY-MM-DD' strings with no time zone. All the math here
// goes through Date.UTC, so the machine's zone and daylight saving never matter.

export type Recurrence =
  | { type: 'none' }
  | { type: 'fixed'; month: number; day: number }
  // weekday: 0 is Sunday. n: 1 to 4, or 5 for the last one of the month.
  | { type: 'nth_weekday'; month: number; weekday: number; n: number }

const ZONE = 'America/New_York'
const eastern = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' })

// The one definition of "today": the calendar date in New York. Events and the daily
// digest both follow it, so an evening event doesn't turn into yesterday at 7pm.
export function today(now: Date): string {
  return eastern.format(now)
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/

export function parseDate(date: string): { y: number; m: number; d: number } | null {
  const match = DATE.exec(date)
  if (!match) return null
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const check = new Date(Date.UTC(y, m - 1, d))
  const real = check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d
  return real && y >= 1900 ? { y, m, d } : null
}

export const isDate = (value: unknown): value is string => typeof value === 'string' && parseDate(value) !== null

function format(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function parsed(date: string) {
  const p = parseDate(date)
  if (!p) throw new Error(`Not a calendar date: ${date}`)
  return p
}

const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate()

export function addDays(date: string, days: number): string {
  const { y, m, d } = parsed(date)
  const t = new Date(Date.UTC(y, m - 1, d + days))
  return format(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
}

// The same day of a later month, or the month's last day if it has no such day.
export function addMonths(date: string, months: number): string {
  const { y, m, d } = parsed(date)
  const t = new Date(Date.UTC(y, m - 1 + months, 1))
  const year = t.getUTCFullYear()
  const month = t.getUTCMonth() + 1
  return format(year, month, Math.min(d, daysInMonth(year, month)))
}

function inYear(rule: Exclude<Recurrence, { type: 'none' }>, y: number): string {
  if (rule.type === 'fixed') return format(y, rule.month, Math.min(rule.day, daysInMonth(y, rule.month)))
  const firstWeekday = new Date(Date.UTC(y, rule.month - 1, 1)).getUTCDay()
  let day = 1 + ((rule.weekday - firstWeekday + 7) % 7) + 7 * (rule.n - 1)
  // A 5th weekday that the month doesn't have means the last one.
  if (day > daysInMonth(y, rule.month)) day -= 7
  return format(y, rule.month, day)
}

// True when the rule gives exactly this date.
export function occursOn(rule: Recurrence, date: string): boolean {
  const p = parseDate(date)
  return rule.type !== 'none' && p !== null && inYear(rule, p.y) === date
}

// The first date the rule gives that is strictly after `after`.
export function nextDate(rule: Recurrence, after: string): string {
  if (rule.type === 'none') throw new Error('A one-time event has no next date')
  const { y } = parsed(after)
  for (const year of [y, y + 1]) {
    const date = inYear(rule, year)
    if (date > after) return date
  }
  throw new Error('unreachable')
}

const int = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max

// Accepts only well-formed rules, so what the database holds is always usable.
export function parseRecurrence(value: unknown): Recurrence | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  if (v.type === 'none') return { type: 'none' }
  if (v.type === 'fixed' && int(v.month, 1, 12) && int(v.day, 1, 31)) {
    // Feb 29 is allowed (it becomes Feb 28 in other years); Feb 30 and Apr 31 are not.
    const limit = v.month === 2 ? 29 : daysInMonth(2001, v.month)
    return v.day <= limit ? { type: 'fixed', month: v.month, day: v.day } : null
  }
  if (v.type === 'nth_weekday' && int(v.month, 1, 12) && int(v.weekday, 0, 6) && int(v.n, 1, 5)) {
    return { type: 'nth_weekday', month: v.month, weekday: v.weekday, n: v.n }
  }
  return null
}
