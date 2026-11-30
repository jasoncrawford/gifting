import { describe, expect, it } from 'vitest'
import { matchByName } from '../../src/lib/nameMatch'

const people = (...names: string[]) => names.map((name) => ({ name }))
const names = (list: { name: string }[]) => list.map((p) => p.name)

describe('matchByName', () => {
  it('ranks exact, then prefix, then word start, then anywhere', () => {
    const list = people('Natalie', 'Jo Alvarez', 'Alexandra', 'Al', 'Sal')
    expect(names(matchByName(list, 'al'))).toEqual(['Al', 'Alexandra', 'Jo Alvarez', 'Natalie', 'Sal'])
  })

  it('ignores case in the query and the names', () => {
    const list = people('mALLory', 'AL', 'Hal')
    expect(names(matchByName(list, 'Al'))).toEqual(['AL', 'mALLory', 'Hal'])
    expect(names(matchByName(list, 'MALL'))).toEqual(['mALLory'])
  })

  it('keeps the given order within a rank', () => {
    const list = people('Jo Ann', 'Annie', 'Ann Lee', 'Anna')
    expect(names(matchByName(list, 'ann'))).toEqual(['Annie', 'Ann Lee', 'Anna', 'Jo Ann'])
  })

  it('trims the query and treats a blank one as no match', () => {
    expect(names(matchByName(people('Theo'), '  the '))).toEqual(['Theo'])
    expect(matchByName(people('Theo'), '   ')).toEqual([])
  })

  it('leaves out names that do not contain the query', () => {
    expect(matchByName(people('Theo', 'Zoe'), 'x')).toEqual([])
  })
})
