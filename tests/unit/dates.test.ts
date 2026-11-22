import { describe, expect, it } from 'vitest'
import { addDays, nextDate, occursOn, parseRecurrence, today, type Recurrence } from '../../shared/calendar/dates.js'
import { OCCASIONS, suggestOccasions } from '../../shared/calendar/occasions.js'

const rule = (kind: string): Recurrence => OCCASIONS.find((o) => o.kind === kind)!.recurrence

describe('nextDate', () => {
  it('finds Mother\'s Day (2nd Sunday of May) and Father\'s Day (3rd Sunday of June)', () => {
    expect(nextDate(rule('mothers_day'), '2026-11-04')).toBe('2027-05-09')
    expect(nextDate(rule('fathers_day'), '2026-11-04')).toBe('2027-06-20')
    expect(nextDate(rule('mothers_day'), '2026-01-01')).toBe('2026-05-10')
  })

  it('is strictly after the given date', () => {
    expect(nextDate(rule('christmas'), '2026-12-24')).toBe('2026-12-25')
    expect(nextDate(rule('christmas'), '2026-12-25')).toBe('2027-12-25')
    expect(nextDate(rule('mothers_day'), '2027-05-09')).toBe('2028-05-14')
  })

  it('moves Feb 29 to Feb 28 in years without one', () => {
    const leapDay: Recurrence = { type: 'fixed', month: 2, day: 29 }
    expect(nextDate(leapDay, '2026-03-01')).toBe('2027-02-28')
    expect(nextDate(leapDay, '2027-02-28')).toBe('2028-02-29')
    expect(nextDate(leapDay, '2028-02-29')).toBe('2029-02-28')
  })

  it('treats a 5th weekday as the last one when the month has only four', () => {
    const lastMonday: Recurrence = { type: 'nth_weekday', month: 5, weekday: 1, n: 5 }
    expect(nextDate(lastMonday, '2026-01-01')).toBe('2026-05-25')
  })

  it('refuses a one-time event', () => {
    expect(() => nextDate({ type: 'none' }, '2026-01-01')).toThrow()
  })
})

describe('today', () => {
  it('is the date in New York', () => {
    expect(today(new Date('2026-11-05T02:00:00Z'))).toBe('2026-11-04')
    expect(today(new Date('2026-11-05T05:00:00Z'))).toBe('2026-11-05')
    // Daylight saving: UTC-4 in July.
    expect(today(new Date('2026-07-05T03:59:00Z'))).toBe('2026-07-04')
    expect(today(new Date('2026-07-05T04:00:00Z'))).toBe('2026-07-05')
  })
})

describe('occursOn', () => {
  it('says whether a rule gives a date', () => {
    expect(occursOn({ type: 'fixed', month: 3, day: 14 }, '2027-03-14')).toBe(true)
    expect(occursOn({ type: 'fixed', month: 3, day: 14 }, '2027-03-15')).toBe(false)
    expect(occursOn({ type: 'fixed', month: 2, day: 29 }, '2027-02-28')).toBe(true)
    expect(occursOn({ type: 'nth_weekday', month: 5, weekday: 0, n: 2 }, '2027-05-09')).toBe(true)
    expect(occursOn({ type: 'none' }, '2027-05-09')).toBe(false)
  })
})

describe('calendar helpers', () => {
  it('adds days across month and year ends', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28')
  })

  it('validates recurrence rules', () => {
    expect(parseRecurrence({ type: 'none' })).toEqual({ type: 'none' })
    expect(parseRecurrence({ type: 'fixed', month: 2, day: 29 })).toEqual({ type: 'fixed', month: 2, day: 29 })
    expect(parseRecurrence({ type: 'fixed', month: 2, day: 30 })).toBeNull()
    expect(parseRecurrence({ type: 'fixed', month: 13, day: 1 })).toBeNull()
    expect(parseRecurrence({ type: 'nth_weekday', month: 5, weekday: 0, n: 2 })).toEqual({
      type: 'nth_weekday', month: 5, weekday: 0, n: 2,
    })
    expect(parseRecurrence({ type: 'nth_weekday', month: 5, weekday: 7, n: 2 })).toBeNull()
    expect(parseRecurrence({ type: 'nth_weekday', month: 5, weekday: 0, n: 6 })).toBeNull()
    expect(parseRecurrence('daily')).toBeNull()
  })
})

describe('suggestOccasions', () => {
  it('lists occasions in the next three months, in date order', () => {
    expect(suggestOccasions([], '2026-11-04')).toEqual([
      { kind: 'christmas', title: 'Christmas', date: '2026-12-25' },
    ])
    expect(suggestOccasions([], '2027-02-01').map((o) => o.kind)).toEqual(['valentines'])
    expect(suggestOccasions([], '2027-04-01').map((o) => o.kind)).toEqual(['mothers_day', 'fathers_day'])
  })

  it('includes an occasion that is today', () => {
    expect(suggestOccasions([], '2026-12-25')[0]).toMatchObject({ kind: 'christmas', date: '2026-12-25' })
  })

  it('excludes occasions the person already has', () => {
    expect(suggestOccasions(['christmas'], '2026-11-04').map((o) => o.kind)).toEqual(['valentines'])
  })

  it('gives the single next occasion when none is that close', () => {
    expect(suggestOccasions([], '2026-12-26')).toEqual([
      { kind: 'valentines', title: "Valentine's Day", date: '2027-02-14' },
    ])
    expect(suggestOccasions(['valentines'], '2026-12-26')).toEqual([
      { kind: 'mothers_day', title: "Mother's Day", date: '2027-05-09' },
    ])
  })

  it('is empty when the person has every occasion', () => {
    expect(suggestOccasions(OCCASIONS.map((o) => o.kind), '2026-11-04')).toEqual([])
  })
})
