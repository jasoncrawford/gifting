import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { linkify } from '../../src/lib/linkify'

const html = (text: string) => renderToStaticMarkup(createElement('p', null, ...linkify(text)))

describe('linkify', () => {
  it('links http and https addresses, opening in a new tab without passing anything on', () => {
    expect(html('See https://shop.example/boots?size=8 now')).toBe(
      '<p>See <a href="https://shop.example/boots?size=8" target="_blank" rel="noopener nofollow">https://shop.example/boots?size=8</a> now</p>',
    )
    expect(html('http://a.example')).toContain('href="http://a.example/"')
  })

  it('keeps trailing punctuation out of the link', () => {
    expect(html('Try https://a.example/x.')).toContain('>https://a.example/x</a>.</p>')
    expect(html('Try https://a.example/x, then more')).toContain('>https://a.example/x</a>, then')
    expect(html('Really https://a.example/x?!')).toContain('>https://a.example/x</a>?!</p>')
    expect(html('(see https://a.example/x)')).toContain('>https://a.example/x</a>)</p>')
  })

  it('keeps a closing bracket that belongs to the address', () => {
    expect(html('https://en.wikipedia.org/wiki/Boot_(footwear)')).toContain('>https://en.wikipedia.org/wiki/Boot_(footwear)</a>')
    expect(html('(https://en.wikipedia.org/wiki/Boot_(footwear))')).toContain('Boot_(footwear)</a>)</p>')
  })

  it('leaves every other scheme as plain text', () => {
    for (const text of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'ftp://a.example/x', 'file:///etc/passwd', 'vbscript:x']) {
      expect(html(text)).not.toContain('<a')
    }
    expect(html('click javascript:alert(1) or http://ok.example')).toBe(
      '<p>click javascript:alert(1) or <a href="http://ok.example/" target="_blank" rel="noopener nofollow">http://ok.example</a></p>',
    )
  })

  it('does not link a scheme with nothing after it, or one glued to a word', () => {
    expect(html('http:// nothing')).not.toContain('<a')
    expect(html('xhttps://a.example')).not.toContain('<a')
  })

  it('shows markup as text', () => {
    const out = html('<b>bold</b> and <script>alert(1)</script> https://a.example/ok')
    expect(out).toContain('&lt;b&gt;bold&lt;/b&gt;')
    expect(out).toContain('&lt;script&gt;')
    expect(out).not.toContain('<b>')
    expect(out).not.toContain('<script>')
    expect(out.match(/<a /g)).toHaveLength(1)
  })

  it('returns plain text unchanged', () => {
    expect(linkify('Just words.\nTwo lines.')).toEqual(['Just words.\nTwo lines.'])
    expect(linkify('')).toEqual([])
  })
})
