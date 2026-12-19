import { describe, expect, it } from 'vitest'
import { avatarInitials } from '../../shared/avatar.js'

describe('avatarInitials', () => {
  it('is the first and last initials of the name', () => {
    expect(avatarInitials('David Crawford')).toBe('DC')
    expect(avatarInitials('Mary Ann Jones')).toBe('MJ')
    expect(avatarInitials('  priya   patel ')).toBe('PP')
  })
  it('is one initial for a one-word name', () => {
    expect(avatarInitials('Grandma')).toBe('G')
    expect(avatarInitials('  sam ')).toBe('S')
  })
  it('takes whole letters, not halves of them', () => {
    expect(avatarInitials('Élodie Ünal')).toBe('ÉÜ')
    expect(avatarInitials('𝓐nna Lee')).toBe('𝓐L')
  })
  it('is a question mark for no name', () => {
    expect(avatarInitials('')).toBe('?')
    expect(avatarInitials('   ')).toBe('?')
  })
})
