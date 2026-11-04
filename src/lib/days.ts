import { parseDate, today } from '../../server/calendar/dates'

// Calendar dates are 'YYYY-MM-DD' strings. Today is the date in New York, as on the server.
export const todayInNewYork = (): string => today(new Date())

const dayNumber = (date: string): number => {
  const p = parseDate(date)!
  return Date.UTC(p.y, p.m - 1, p.d) / 86_400_000
}

export const daysUntil = (date: string, from: string = todayInNewYork()): number => dayNumber(date) - dayNumber(from)

export function daysLabel(date: string, from?: string): string {
  const n = daysUntil(date, from)
  if (n === 0) return 'Today'
  if (n === 1) return 'Tomorrow'
  return `${n} days to go`
}

const format = (options: Intl.DateTimeFormatOptions) => (date: string) =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...options }).format(new Date(`${date}T00:00:00Z`))

const withYear = (date: string) => parseDate(date)!.y !== parseDate(todayInNewYork())!.y

// "Friday, December 25", with the year when it isn't this one.
export const formatDay = (date: string): string =>
  format({ weekday: 'long', month: 'long', day: 'numeric', ...(withYear(date) ? { year: 'numeric' } : {}) })(date)

// "Dec 25"
export const formatShort = format({ month: 'short', day: 'numeric' })

// "December 25, 2024"
export const formatFull = format({ month: 'long', day: 'numeric', year: 'numeric' })
