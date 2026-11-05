import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseReply } from '../../server/email/parse-reply.js'

// The fixtures are constructed from what each client is known to send, not captured from real mail.
const dir = path.join(import.meta.dirname, '..', 'fixtures', 'replies')
type Fixture = { client: string; text: string | null; html: string | null; expected: string }
const fixtures = readdirSync(dir)
  .filter((n) => n.endsWith('.json'))
  .map((n) => [n.replace(/\.json$/, ''), JSON.parse(readFileSync(path.join(dir, n), 'utf8')) as Fixture] as const)

describe('parseReply: recorded replies', () => {
  it('has fixtures for Gmail, Outlook and Apple Mail', () => {
    const names = fixtures.map(([n]) => n)
    for (const prefix of ['gmail', 'outlook', 'apple-mail']) expect(names.some((n) => n.startsWith(prefix)), prefix).toBe(true)
  })

  for (const [name, f] of fixtures) {
    it(`${name}: ${f.client}`, () => {
      expect(parseReply({ text: f.text, html: f.html })).toBe(f.expected)
    })
  }
})

describe('parseReply: HTML only', () => {
  it('turns HTML into text without keeping any markup', () => {
    const out = parseReply({
      text: null,
      html: '<p>Hello <b>there</b></p><script>alert(1)</script><style>p{}</style><p>Second&nbsp;line &lt;b&gt;not bold&lt;/b&gt;</p><!-- hidden --><ul><li>one</li><li>two</li></ul>',
    })
    expect(out).toBe('Hello there\n\nSecond line <b>not bold</b>\n\n- one\n- two')
    expect(out).not.toContain('alert')
    expect(out).not.toContain('hidden')
  })

  it('uses the HTML when the text part is empty', () => {
    expect(parseReply({ text: '  \r\n', html: '<div>From HTML</div>' })).toBe('From HTML')
  })

  it('drops quoted blocks however they are nested, and what follows an Outlook reply header', () => {
    expect(
      parseReply({
        text: null,
        html: '<div>Top</div><div class="x gmail_quote"><div><div>inner</div></div>quoted</div><div>Middle</div><blockquote><blockquote>deep</blockquote>q</blockquote><div id="appendsrc">yahoo quote</div><div>after</div>',
      }),
    ).toBe('Top\nMiddle')
    expect(parseReply({ text: null, html: '<div>Top</div><div id="divRplyFwdMsg">From: x</div><div>quoted</div>' })).toBe('Top')
  })

  it('does not run away on unclosed or hostile markup', () => {
    expect(parseReply({ text: null, html: '<div>a<div>b<' + '<'.repeat(5000) })).toContain('a')
    expect(parseReply({ text: null, html: '<a href="x>y">link</a> after' })).toBe('link after')
  })
})

describe('parseReply: cleanup', () => {
  it('strips control characters but keeps line breaks and tabs, and normalises CRLF', () => {
    expect(parseReply({ text: 'a\u0000b\u0007c\r\nd\te\u200bf\u202e', html: null })).toBe('abc\nd\tef')
  })

  it('keeps unicode text and emoji', () => {
    expect(parseReply({ text: 'Très bien 🎁 — merci', html: null })).toBe('Très bien 🎁 — merci')
  })

  it('returns an empty string for nothing', () => {
    expect(parseReply({ text: null, html: null })).toBe('')
    expect(parseReply({ text: '', html: '' })).toBe('')
  })

  it('leaves a very long body for the caller to refuse, and still finishes quickly', () => {
    const started = Date.now()
    const out = parseReply({ text: 'word '.repeat(40_000), html: null })
    expect(out.length).toBeGreaterThan(10_000)
    expect(Date.now() - started).toBeLessThan(3000)
  })
})
