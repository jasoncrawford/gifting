import { describe, expect, it } from 'vitest'
import { parsePastedContact } from '../../src/lib/pastedContact.js'

describe('parsePastedContact', () => {
  it('splits a name and address as Gmail copies them', () => {
    expect(parsePastedContact('Jane Smith <jane@example.com>')).toEqual({ name: 'Jane Smith', email: 'jane@example.com' })
    expect(parsePastedContact('  Jane Smith<jane@example.com>\n')).toEqual({ name: 'Jane Smith', email: 'jane@example.com' })
  })

  it('takes the quotes off a quoted name, and keeps its comma', () => {
    expect(parsePastedContact('"Smith, Jane" <jane@example.com>')).toEqual({ name: 'Smith, Jane', email: 'jane@example.com' })
    expect(parsePastedContact("'Jane Smith' <jane@example.com>")).toEqual({ name: 'Jane Smith', email: 'jane@example.com' })
  })

  it('reads an address with no name', () => {
    expect(parsePastedContact('<jane@example.com>')).toEqual({ name: '', email: 'jane@example.com' })
    expect(parsePastedContact(' jane@example.com ')).toEqual({ name: '', email: 'jane@example.com' })
  })

  it('leaves anything else alone', () => {
    for (const text of [
      'Jane Smith',
      '',
      'Jane <jane@example>',
      'Jane <not an address>',
      'Jane Smith <jane@example.com>, Bob <bob@example.com>',
      'jane@example.com, bob@example.com',
      'Jane <jane@example.com> extra',
      'x'.repeat(1000) + ' <a@b.test>',
    ]) {
      expect(parsePastedContact(text), text).toBeNull()
    }
  })
})
