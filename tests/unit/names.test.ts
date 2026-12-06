import { describe, expect, it } from 'vitest'
import { labelsFor, shortNameOf, storedShortName } from '../../shared/names.js'

const p = (id: string, name: string, shortName: string | null = null) => ({ id, name, shortName: shortNameOf(name, shortName) })

describe('shortNameOf', () => {
  it('is the first word of the full name', () => {
    expect(shortNameOf('David Crawford', null)).toBe('David')
    expect(shortNameOf('  Priya  ', null)).toBe('Priya')
  })
  it('is what the person goes by, when they gave one', () => {
    expect(shortNameOf('Robert Smith', 'Bob')).toBe('Bob')
    expect(shortNameOf('Mary Ann Jones', ' Mary Ann ')).toBe('Mary Ann')
  })
  it('is the whole name when there are no spaces, and empty for no name', () => {
    expect(shortNameOf('Grandma', null)).toBe('Grandma')
    expect(shortNameOf('', null)).toBe('')
  })
})

describe('storedShortName', () => {
  it('keeps nothing when it is blank or the same as the first word', () => {
    expect(storedShortName('David Crawford', '')).toBeNull()
    expect(storedShortName('David Crawford', '  ')).toBeNull()
    expect(storedShortName('David Crawford', 'David')).toBeNull()
    expect(storedShortName('David Crawford', ' David ')).toBeNull()
  })
  it('keeps anything else, trimmed', () => {
    expect(storedShortName('Robert Smith', ' Bob ')).toBe('Bob')
    expect(storedShortName('David Crawford', 'david')).toBe('david')
  })
})

describe('labelsFor', () => {
  it('gives everyone their short name when no two are alike', () => {
    const labels = labelsFor([p('1', 'David Crawford'), p('2', 'Priya Shah'), p('3', 'Robert Smith', 'Bob')])
    expect([...labels.values()]).toEqual(['David', 'Priya', 'Bob'])
  })
  it('adds the last initial for people who share a short name, ignoring case', () => {
    const labels = labelsFor([p('1', 'David Crawford'), p('2', 'david Miller'), p('3', 'Priya Shah')])
    expect(labels.get('1')).toBe('David C.')
    expect(labels.get('2')).toBe('david M.')
    expect(labels.get('3')).toBe('Priya')
  })
  it('uses the full name when the initial would not tell them apart', () => {
    const labels = labelsFor([p('1', 'David Crawford'), p('2', 'David Cole'), p('3', 'David Miller')])
    expect(labels.get('1')).toBe('David Crawford')
    expect(labels.get('2')).toBe('David Cole')
    expect(labels.get('3')).toBe('David M.')
  })
  it('uses the full name for someone with only one name, or a short name that is the last word', () => {
    const labels = labelsFor([p('1', 'David'), p('2', 'David Crawford'), p('3', 'Lee Ann Smith', 'Smith'), p('4', 'Jo Smith', 'Smith')])
    expect(labels.get('1')).toBe('David')
    expect(labels.get('2')).toBe('David C.')
    expect(labels.get('3')).toBe('Lee Ann Smith')
    expect(labels.get('4')).toBe('Jo Smith')
  })
  it('keeps a full-name label from landing on someone else’s label', () => {
    // "David C." is someone's whole short name, so the other David C. can't have it.
    const labels = labelsFor([p('1', 'David Crawford'), p('2', 'David Miller'), p('3', 'Dave Cole', 'David C.')])
    expect(labels.get('1')).toBe('David Crawford')
    expect(labels.get('2')).toBe('David M.')
    expect(labels.get('3')).toBe('David C.')
  })
  it('handles Sr and Jr with the same full name: each gets the full name', () => {
    const labels = labelsFor([p('1', 'David Crawford'), p('2', 'David Crawford')])
    expect(labels.get('1')).toBe('David Crawford')
    expect(labels.get('2')).toBe('David Crawford')
  })
})
