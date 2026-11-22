import { addDays, addMonths, nextDate, type Recurrence } from './dates.js'

export type Occasion = { kind: string; title: string; recurrence: Recurrence }

// Known holidays. Their dates come from the rule, never from the client.
export const OCCASIONS: Occasion[] = [
  { kind: 'christmas', title: 'Christmas', recurrence: { type: 'fixed', month: 12, day: 25 } },
  { kind: 'valentines', title: "Valentine's Day", recurrence: { type: 'fixed', month: 2, day: 14 } },
  { kind: 'mothers_day', title: "Mother's Day", recurrence: { type: 'nth_weekday', month: 5, weekday: 0, n: 2 } },
  { kind: 'fathers_day', title: "Father's Day", recurrence: { type: 'nth_weekday', month: 6, weekday: 0, n: 3 } },
]

export const occasionFor = (kind: string): Occasion | undefined => OCCASIONS.find((o) => o.kind === kind)

// The next date on or after `today`.
export const upcomingDate = (rule: Recurrence, today: string): string => nextDate(rule, addDays(today, -1))

export type Suggestion = { kind: string; title: string; date: string }

// Occasions within three months, or the single next one if none is that close.
// Ones the person already has are left out.
export function suggestOccasions(existingKinds: string[], today: string): Suggestion[] {
  const upcoming = OCCASIONS.filter((o) => !existingKinds.includes(o.kind))
    .map((o) => ({ kind: o.kind, title: o.title, date: upcomingDate(o.recurrence, today) }))
    .sort((a, b) => a.date.localeCompare(b.date))
  const soon = upcoming.filter((o) => o.date <= addMonths(today, 3))
  return soon.length > 0 ? soon : upcoming.slice(0, 1)
}
