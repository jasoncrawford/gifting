import { describe, expect, it } from 'vitest'
import { parseAddresses } from '../../server/email/address.js'

describe('parseAddresses', () => {
  it('reads plain addresses, with or without a display name, in lowercase', () => {
    expect(parseAddresses('Ruth@Example.com')).toEqual(['ruth@example.com'])
    expect(parseAddresses('Ruth <ruth@example.com>')).toEqual(['ruth@example.com'])
    expect(parseAddresses('"Ruth, the Great" <RUTH@example.com>')).toEqual(['ruth@example.com'])
    expect(parseAddresses('ruth@example.com (Ruth)')).toEqual(['ruth@example.com'])
    expect(parseAddresses('"a@b.test" <ruth@example.com>')).toEqual(['ruth@example.com'])
  })

  it('reads lists and groups', () => {
    expect(parseAddresses('a@x.test, B <b@x.test>')).toEqual(['a@x.test', 'b@x.test'])
    expect(parseAddresses('Team: a@x.test, b@x.test;')).toEqual(['a@x.test', 'b@x.test'])
    expect(parseAddresses('')).toEqual([])
  })

  it('refuses anything it can not read as an address', () => {
    for (const bad of ['not an address', 'a@b', '<a@b.test', 'a@b.test>', '"unclosed <a@b.test>', '(open a@b.test', 'a b@c.test', 'a@b.test, junk', 'x'.repeat(3000)]) {
      expect(parseAddresses(bad), bad).toBeNull()
    }
  })
})
