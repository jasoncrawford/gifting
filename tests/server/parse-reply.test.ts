import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ReplyTooLong, parseReply, visibleCids } from '../../server/email/parse-reply.js'
import { render } from '../../server/email/templates/index.js'
import '../../server/email/templates/all.js'
import { env } from '../../server/env.js'
import { Comment } from '../../server/models/comment.js'
import { Idea } from '../../server/models/idea.js'
import { Person } from '../../server/models/person.js'
import { mutate } from '../../server/mutate.js'
import { christmasFixture, type Fixture as PeopleFixture } from './helpers/fixtures.js'

// The fixtures are constructed from what each client is known to send, not captured from real mail.
const dir = path.join(import.meta.dirname, '..', 'fixtures', 'replies')
type Fixture = { client: string; text: string | null; html: string | null; expected: string }
const fixtures = readdirSync(dir)
  .filter((n) => n.endsWith('.json'))
  .map((n) => [n.replace(/\.json$/, ''), JSON.parse(readFileSync(path.join(dir, n), 'utf8')) as Fixture] as const)

describe('parseReply: replies constructed to match each client', () => {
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

describe('parseReply: nothing that signs someone in gets through', () => {
  const SECRET = 'S3cretT0ken-abcdefghijklmnopqrstuvwxyz_0123'
  const L = `${env.APP_URL}/l/${SECRET}?next=%2Fideas%2Fx`
  const U = `${env.APP_URL}/unsubscribe?t=UNSUBpayload.UNSUBsignature`
  const anchors = (sep: string) =>
    `Priya can't see this\n\nRuth commented\nThe grey one.\n\nReply to this email to add a comment.\n\nOpen in Under Wraps${sep}<${L}>\n\nYou're getting this because you follow this idea or are down to give it.\nStop emails about this idea${sep}<${U}>\nStop all email from Under Wraps${sep}<${U}2>\n`
  const hdr = (a: string, b: string, c: string, d: string) => `${a}: Ruth via Under Wraps <n@x.test>\n${b}: 3 Nov 2026 16:12\n${c}: Sam <s@x.test>\n${d}: Gift idea\n\n`
  const clean = (out: string) => {
    expect(out).not.toContain(SECRET)
    expect(out).not.toContain('UNSUB')
  }

  // The reviewer's probes (leak2.mts): each of these posted a live link.
  const leaked: Record<string, string> = {
    'Gmail forward': `FYI\n\n---------- Forwarded message ---------\nFrom: Ruth <n@x.test>\nDate: Tue\nSubject: Gift idea\nTo: Sam\n\n\n${anchors(' ')}`,
    'Apple forward': `FYI\n\nBegin forwarded message:\n\nFrom: Ruth <n@x.test>\nSubject: Gift\nDate: Nov 3\nTo: Sam\n\n${anchors(' ')}`,
    'Outlook en': `Ok\n\n${hdr('From', 'Sent', 'To', 'Subject')}${anchors('')}`,
    'Outlook sv': `Ok\n\n${hdr('Från', 'Skickat', 'Till', 'Ämne')}${anchors('')}`,
    'Outlook pl': `Ok\n\n${hdr('Od', 'Wysłano', 'Do', 'Temat')}${anchors('')}`,
    'Outlook ru': `Да\n\n${hdr('От', 'Отправлено', 'Кому', 'Тема')}${anchors('')}`,
    'Outlook ja': `はい\n\n${hdr('差出人', '送信日時', '宛先', '件名')}${anchors('')}`,
    'Outlook zh': `好\n\n${hdr('发件人', '发送时间', '收件人', '主题')}${anchors('')}`,
    'unmarked, no space': `Ok\n\n${anchors('')}`,
    'unmarked, space': `Ok\n\n${anchors(' ')}`,
    'separator line': `Ok\n\n----\n${anchors('')}`,
    'Korean wrote line': `네\n\n2026년 11월 3일 (화) 오후 4:12, Ruth <n@x.test>님이 작성:\n\n${anchors(' ')}`,
    'Hebrew wrote line': `Ok\n\nבתאריך יום ג׳, 3 בנוב׳ 2026 ב-16:12 מאת Ruth:\n${anchors(' ')}`,
    'wrapped label': `Ok\n\nOpen in Under Wraps:\n${L}\n`,
    'pipe quoted': `Yes.\n\n| Open in Under Wraps: ${L}\n| Stop emails about this idea: ${U}\n`,
    'indent quoted': `Yes.\n\n    Open in Under Wraps: ${L}\n    Stop emails: ${U}\n`,
    'bare link': `Sign in with this: ${L}`,
  }
  for (const [name, text] of Object.entries(leaked)) {
    it(`keeps no token: ${name}`, () => clean(parseReply({ text, html: null })))
  }

  it('cuts at our fingerprint rather than removing one line, so real text above it stays', () => {
    expect(parseReply({ text: `Ok\n\nReply to this email to add a comment.\nanything after this\n${L}`, html: null })).toBe('Ok')
    expect(parseReply({ text: `Ok\n\nOpen in Under Wraps\nmore`, html: null })).toBe('Ok')
    expect(parseReply({ text: `Ok\n\nStop emails about this idea<${U}>\nmore`, html: null })).toBe('Ok')
  })

  it('leaves words that only start like a label alone', () => {
    expect(parseReply({ text: 'Open in Under Wrapstown tomorrow', html: null })).toBe('Open in Under Wrapstown tomorrow')
  })

  it('replaces token links wrapped by SafeLinks or urldefense, or percent-encoded', () => {
    const wrapped = [
      `https://nam02.safelinks.protection.outlook.com/?url=${encodeURIComponent(L)}&data=05%7C01&reserved=0`,
      `https://nam02.safelinks.protection.outlook.com/?url=${encodeURIComponent(encodeURIComponent(L))}&reserved=0`,
      `https://urldefense.com/v3/__${L}__;!!abc!def$`,
      `https://urldefense.proofpoint.com/v2/url?u=${L.replace(':', '-3A').replaceAll('/', '_')}&d=DwMF`,
      L.toUpperCase().replace('HTTP', 'http').replace(SECRET.toUpperCase(), SECRET),
    ]
    for (const url of wrapped) {
      const out = parseReply({ text: `See ${url} please`, html: null })
      expect(out, url).toBe('See [link removed] please')
    }
  })

  it('replaces every kind of token link and reply address, and leaves other links', () => {
    const host = new URL(env.APP_URL).host
    const replaced = [
      `${env.APP_URL}/u/abc`, `${env.APP_URL}/unsubscribe?t=abc.def`, `${env.APP_URL}/api/unsubscribe?t=abc`,
      `${env.APP_URL}/settings?sensitive=abc`, `${env.APP_URL}/settings?confirmEmail=abc`, `${env.APP_URL}/settings?a=1&amp;sensitive=abc`,
      `${host}/l/abc`, `reply+${'a'.repeat(40)}@${env.MAIL_DOMAIN}`, `REPLY+${'A'.repeat(40)}@elsewhere.test`,
      `mailto:reply%2B${'a'.repeat(40)}%40${env.MAIL_DOMAIN}`,
    ]
    for (const item of replaced) expect(parseReply({ text: `x ${item} y`, html: null }), item).toBe('x [link removed] y')
    const kept = [
      'https://shop.test/l/boots', `${env.APP_URL}/ideas/123`, `${env.APP_URL}/settings`, `https://not${host}/l/abc`,
      'https://shop.test/unsubscribe?t=1', 'https://shop.test/?sensitive=1', 'reply+short@example.test',
    ]
    for (const item of kept) expect(parseReply({ text: `x ${item} y`, html: null }), item).toBe(`x ${item} y`)
  })

  it('leaves what it cannot recognise for the real-token check, and does not guess from shape', () => {
    expect(parseReply({ text: 'ThisIsAReallyLongCamelCaseIdentifierName123', html: null })).toBe('ThisIsAReallyLongCamelCaseIdentifierName123')
    expect(parseReply({ text: `Write to reply+${'a'.repeat(40)} ok`, html: null })).toBe(`Write to reply+${'a'.repeat(40)} ok`)
  })

  const ownWords = [
    'Reply to this email to add a comment, it says, but does it work?',
    'Open in Under Wraps and look at the grey one.',
    'Stop emails about this idea please, I get too many.',
    'Stop all email from Under Wraps is what I did.',
    "You're getting this because I asked Sam to add you.",
    "You're getting this because you follow this idea, sorry about that.",
  ]
  for (const line of ownWords) {
    it(`keeps a person's own words: ${line}`, () => {
      expect(parseReply({ text: `Hello.\n\n${line}\nMore from me.`, html: null })).toBe(`Hello.\n\n${line}\nMore from me.`)
    })
  }

  const ourLines = [
    'Reply to this email to add a comment.',
    'Reply to this email to add a comment',
    '*Reply to this email to add a comment.*',
    'Open in Under Wraps',
    'Open in Under Wraps: x',
    'Open in Under Wraps<x>',
    'Open in Under Wraps <x>',
    'Open in Under Wraps http://x.test',
    'Stop emails about this idea https://x.test',
    "You're getting this because you follow this idea or are down to give it.",
    "You're getting this because you're down to give this gift.",
  ]
  for (const line of ourLines) {
    it(`cuts at our own line: ${line}`, () => {
      expect(parseReply({ text: `Hello.\n\n${line}\nanything`, html: null })).toBe('Hello.')
    })
  }

  const quotedHtml: Record<string, string> = {
    'stray close inside a blockquote': `<div>Ok</div><div><blockquote>q1</div>LEAK ${L}</blockquote>`,
    'URL as visible text, no quote markup': `<div>Ok</div><br><div>On Tue, Ruth wrote:</div><div>Open in Under Wraps: ${L}</div>`,
    'pre': `<pre>Ok\n\nOn Tue, Ruth wrote:\n${L}</pre>`,
    'anchor text only': `<div>Ok</div><table><tr><td><a href="${L}">Open in Under Wraps</a></td></tr></table><p><a href="${U}">Stop emails about this idea</a></p>`,
    'broken closing inside gmail_quote': `<div>Ok<div class="gmail_quote">quoted</div></div><div class="gmail_quote"><div>a</div></div></div>rest ${L}</div>`,
  }
  for (const [name, html] of Object.entries(quotedHtml)) {
    it(`keeps no token from HTML: ${name}`, () => {
      const out = parseReply({ text: null, html })
      clean(out)
      expect(out.startsWith('Ok') || out === '').toBe(true)
    })
  }
})

describe('parseReply: every client transform of the real comment email', () => {
  const NOW = new Date('2026-11-10T15:00:00Z')

  it('never lets a token from the rendered mail through', async () => {
    const f: PeopleFixture<string, string> = await christmasFixture()
    const idea = (await Idea.find(f.ideas.scarfForPriya.id))!
    const ruth = (await Person.get(f.people.ruth.id))!
    const alex = f.people.alex
    const made = await mutate(
      (ctx) => Comment.post(ctx, { idea, author: ruth, body: 'The grey one.', images: [], taggedIds: [], source: 'web' }),
      { now: NOW },
    )
    const mail = await render('comment', { ideaId: idea.id, commentId: made.id }, { id: alex.id, name: alex.name, email: alex.email! }, NOW)

    const urls = [...mail.text.matchAll(/https?:\/\/\S+/g)].map((m) => m[0])
    const secrets = urls.flatMap((u) => [/\/l\/([^?\s]+)/.exec(u)?.[1], /[?&]t=(\S+)/.exec(u)?.[1]]).filter((s): s is string => !!s)
    secrets.push(/reply\+([0-9a-f]{40})/.exec(mail.replyTo!)![1])
    expect(secrets.length).toBeGreaterThanOrEqual(4)
    const noToken = (out: string, label: string) => {
      for (const s of secrets) expect(out, `${label}\n${out}`).not.toContain(s)
      expect(out, label).not.toMatch(/\/l\/|[?&]t=|reply\+/i)
    }

    const pasted = `${mail.text}\nReply-To: ${mail.replyTo}\n`
    const line = /^(.+?): (https?:\/\/\S+)$/gm
    const safe = (u: string) => `https://nam02.safelinks.protection.outlook.com/?url=${encodeURIComponent(u)}&data=05%7C01&reserved=0`
    const defense = (u: string) => `https://urldefense.com/v3/__${u}__;!!abc!def$`
    const linkForms: Record<string, (t: string) => string> = {
      'as rendered': (t) => t,
      'Text<url>': (t) => t.replace(line, '$1<$2>'),
      'Text <url>': (t) => t.replace(line, '$1 <$2>'),
      'label:\\nurl': (t) => t.replace(line, '$1:\n$2'),
      'SafeLinks': (t) => t.replace(line, (_, label: string, u: string) => `${label} <${safe(u)}>`),
      'urldefense': (t) => t.replace(line, (_, label: string, u: string) => `${label}: ${defense(u)}`),
      // The labels are lost, so only the scrub can catch them.
      'bare urls': (t) => t.replace(line, '$2').replace(/^Reply to this email.*$/m, ''),
      'bare SafeLinks': (t) => t.replace(line, (_, __: string, u: string) => safe(u)).replace(/^Reply to this email.*$/m, ''),
      'bare urldefense': (t) => t.replace(line, (_, __: string, u: string) => defense(u)).replace(/^Reply to this email.*$/m, ''),
    }
    const quoting: Record<string, (t: string) => string> = {
      'none': (t) => t,
      '> ': (t) => t.split('\n').map((l) => `> ${l}`).join('\n'),
      '| ': (t) => t.split('\n').map((l) => `| ${l}`).join('\n'),
      'indent': (t) => t.split('\n').map((l) => `    ${l}`).join('\n'),
    }
    const block = (a: string, b: string, c: string, d: string) => `${a}: Ruth via Under Wraps <n@x.test>\n${b}: 3 Nov 2026\n${c}: Sam\n${d}: Gift idea\n\n`
    const headers: Record<string, string> = {
      'no header': '',
      'On wrote': 'On Tue, Nov 3, 2026 at 4:12 PM Ruth <n@x.test> wrote:\n\n',
      'Gmail forward': '---------- Forwarded message ---------\nFrom: Ruth <n@x.test>\nDate: Tue\nSubject: Gift\nTo: Sam\n\n\n',
      'Apple forward': 'Begin forwarded message:\n\nFrom: Ruth <n@x.test>\nSubject: Gift\nDate: Nov 3\nTo: Sam\n\n',
      'Outlook en': block('From', 'Sent', 'To', 'Subject'),
      'Outlook de': block('Von', 'Gesendet', 'An', 'Betreff'),
      'Outlook fr': block('De', 'Envoyé', 'À', 'Objet'),
      'Outlook es': block('De', 'Enviado', 'Para', 'Asunto'),
      'Outlook nl': block('Van', 'Verzonden', 'Aan', 'Onderwerp'),
      'Outlook sv': block('Från', 'Skickat', 'Till', 'Ämne'),
      'Outlook pl': block('Od', 'Wysłano', 'Do', 'Temat'),
      'Outlook ru': block('От', 'Отправлено', 'Кому', 'Тема'),
      'Outlook ja': block('差出人', '送信日時', '宛先', '件名'),
      'Outlook zh': block('发件人', '发送时间', '收件人', '主题'),
      'Korean wrote': '2026년 11월 3일 (화) 오후 4:12, Ruth <n@x.test>님이 작성:\n\n',
      'Hebrew wrote': 'בתאריך יום ג׳, 3 בנוב׳ 2026 ב-16:12 מאת Ruth:\n',
    }
    for (const [linkName, links] of Object.entries(linkForms)) {
      for (const [quoteName, quote] of Object.entries(quoting)) {
        for (const [headerName, header] of Object.entries(headers)) {
          const label = `${linkName} / ${quoteName} / ${headerName}`
          noToken(parseReply({ text: `My reply.\n\n${header}${quote(links(pasted))}`, html: null }), label)
          noToken(parseReply({ text: `${header}${quote(links(pasted))}\n\nMy reply below.`, html: null }), `${label} (bottom)`)
        }
      }
    }

    // HTML-only, as the mail was rendered and with the addresses written out as text.
    const visible = urls.map((u) => `<div>${u}</div><div>${safe(u)}</div>`).join('')
    const htmlForms: Record<string, string> = {
      'whole page, unquoted': `<div>My reply.</div>${mail.html}`,
      'whole page in a blockquote': `<div>My reply.</div><blockquote>${mail.html}</blockquote>`,
      'stray close in a blockquote': `<div>My reply.</div><div><blockquote></div>${mail.html}${visible}</blockquote>`,
      'proton': `<div>My reply.</div><div class="protonmail_quote">${mail.html}${visible}</div>`,
      'fastmail': `<div>My reply.</div><div id="qt">${mail.html}${visible}</div>`,
      'visible urls': `<div>My reply.</div>${visible}`,
    }
    for (const [name, html] of Object.entries(htmlForms)) noToken(parseReply({ text: null, html }), name)
  })
})

describe('parseReply: sign-offs', () => {
  const real: [string, string][] = [
    ['Sent via UPS yesterday, tracking below.\nCan you check it?', 'Sent via UPS yesterday, tracking below.\nCan you check it?'],
    ['Sent with love from all of us.\nShe will like it.', 'Sent with love from all of us.\nShe will like it.'],
    ['Sent from my sister, the link is good.', 'Sent from my sister, the link is good.'],
    ['Get Outlook for her birthday, she needs it.', 'Get Outlook for her birthday, she needs it.'],
  ]
  for (const [text, expected] of real) it(`keeps real text: ${text.split('\n')[0]}`, () => expect(parseReply({ text, html: null })).toBe(expected))

  const signOffs = [
    'Sent from my iPhone', 'Sent from my iPad', 'Sent from my Galaxy', 'Sent from my Samsung Galaxy smartphone.', 'Sent from Yahoo Mail for iPhone',
    'Sent from Outlook for iOS', 'Sent from Mail for Windows', 'Sent from Proton Mail', 'Sent with Proton Mail secure email.', 'Get Outlook for iOS', 'Get Outlook for Android',
  ]
  for (const line of signOffs) {
    it(`drops the sign-off: ${line}`, () => expect(parseReply({ text: `Yes please.\n\n${line}\n`, html: null })).toBe('Yes please.'))
  }
})

describe('parseReply: HTML the converter used to mishandle', () => {
  it('drops doctype, processing instructions and downlevel conditionals', () => {
    expect(parseReply({ text: null, html: '<!DOCTYPE html><?xml version="1.0"?><html><body><![if !mso]><div>Ok</div><![endif]></body></html>' })).toBe('Ok')
  })

  it('does not end a skipped block on a stray close of an ancestor', () => {
    expect(parseReply({ text: null, html: '<div>Ok</div><div><blockquote>q1</div>still quoted</blockquote>' })).toBe('Ok')
    expect(parseReply({ text: null, html: '<div>Ok</div><div class="gmail_quote"><p>q</section></main><div>nested</div>still</div>' })).toBe('Ok')
  })

  it('ends a skipped block when its own element closes, however deep', () => {
    expect(parseReply({ text: null, html: '<div>a</div><div class="gmail_quote"><div><div>x</div></div></div><div>b</div>' })).toBe('a\nb')
    expect(parseReply({ text: null, html: '<div>a</div><blockquote><blockquote>x</blockquote>y</blockquote><div>b</div>' })).toBe('a\nb')
  })

  it('removes a tag whose attribute value is very long, such as an inlined picture', () => {
    expect(parseReply({ text: null, html: `<div>Ok<img src="data:image/png;base64,${'A'.repeat(50_000)}"></div>` })).toBe('Ok')
  })

  it('finds the inline pictures left after quotes are removed', () => {
    const html = `<div>Hi<img src="cid:keep@x"><img src='CID:Upper'><img src=cid:bare></div><blockquote><img src="cid:quoted"></blockquote><div id="divRplyFwdMsg"></div><img src="cid:after">`
    expect([...visibleCids(html)].sort()).toEqual(['bare', 'keep@x', 'upper'])
    expect([...visibleCids(null)]).toEqual([])
  })
})

describe('parseReply: hostile input', () => {
  const N = 400_000
  const quick = (name: string, body: { text?: string; html?: string }) =>
    it(`stays quick on ${name}`, () => {
      const started = Date.now()
      try {
        parseReply({ text: body.text ?? null, html: body.html ?? null })
      } catch (err) {
        expect(err).toBeInstanceOf(ReplyTooLong)
      }
      expect(Date.now() - started).toBeLessThan(2000)
    })

  quick('<a repeated', { html: '<a '.repeat(N / 3) })
  quick('<a " repeated', { html: '<a "'.repeat(N / 4) })
  quick("<a ' and <a \" mixed", { html: `<a '<a "`.repeat(N / 7) })
  quick('<!-- repeated', { html: '<!--'.repeat(N / 4) })
  quick('<div> with stray closes', { html: '<div>'.repeat(40_000) + '</x>'.repeat(40_000) })
  quick('<blockquote> nested deep', { html: '<blockquote>'.repeat(30_000) })
  quick('one tag with many attributes', { html: '<a class="b" ' + 'id=x '.repeat(N / 5) + '>' })
  quick('entities', { html: '&amp;'.repeat(N / 5) })
  quick('br', { html: '<br>'.repeat(N / 4) })
  quick('text On a b c', { text: 'On a b c '.repeat(22_000) })
  quick('text On a b c, on many long lines', { text: `${'On a b c '.repeat(2200)}\n`.repeat(10) })
  quick('text On a b c, on many lines just under the length held back', { text: `${'On a b c '.repeat(55)}\n`.repeat(400) })
  quick('text [image:', { text: '[image:'.repeat(28_000) })
  quick('text cid:', { text: 'cid:'.repeat(50_000) })
  quick('text quoted lines', { text: '> a\n'.repeat(50_000) })
  quick('text On lines', { text: 'On \n'.repeat(50_000) })
  quick('text From lines', { text: 'From: a\n'.repeat(25_000) })
  quick('text dashes', { text: '-'.repeat(200_000) })
  quick('text underscores', { text: '_ '.repeat(100_000) })
  quick('one long token-like run', { text: `${new URL(env.APP_URL).hostname}`.repeat(15_000) })
  quick('percent signs', { text: '%25'.repeat(60_000) })

  it('counts anything over the size cap as too long', () => {
    expect(() => parseReply({ text: 'x'.repeat(200_001), html: null })).toThrow(ReplyTooLong)
    expect(() => parseReply({ text: null, html: `<p>${'x'.repeat(1_000_001)}</p>` })).toThrow(ReplyTooLong)
  })

  it('keeps a long paragraph whole, so that the comment limit decides', () => {
    const paragraph = 'All of this is mine. '.repeat(2000).trim()
    expect(parseReply({ text: `${paragraph}\n\nSecond part.`, html: null })).toBe(`${paragraph}\n\nSecond part.`)
    expect(parseReply({ text: `\ue0000\ue001${'x'.repeat(600)}`, html: null })).toBe(`0${'x'.repeat(600)}`)
  })

  it('still sees a quoted long line as quoted', () => {
    expect(parseReply({ text: `Yes\n\nOn Tue, Ruth wrote:\n> ${'x'.repeat(50_000)}\n`, html: null })).toBe('Yes')
  })
})
