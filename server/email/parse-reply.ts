import EmailReplyParser from 'email-reply-parser'

// Reads what the sender wrote in a reply: no quoted message, no signature, no markup. Pure, so the
// recorded fixtures in tests/fixtures/replies can pin it. The caller decides what an empty or
// overlong result means.

// Mail bodies are untrusted and the parser's cost grows with size, so nothing past this is read.
// It is far above the comment limit, so an overlong reply is still seen as overlong.
const INPUT_MAX = 200_000

// Control characters other than tab and newline, plus the invisible characters that can disguise
// text or flip its direction. U+200C and U+200D stay: emoji sequences and several scripts need them.
const UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g

// A half of an emoji, cut apart by the size limit or broken in transit, can't be stored.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

// --- HTML to text ---

const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'wbr', 'col', 'area', 'base', 'source', 'track', 'embed'])
// Content that is never the sender's words.
const HIDDEN = new Set(['script', 'style', 'head', 'title', 'template', 'noscript'])
// Mail apps mark the quoted original in these ways; the element and all it holds is dropped.
const QUOTE_CLASS = /(^|\s)(gmail_quote\S*|yahoo_quoted)(\s|$)/i
// Outlook and Yahoo put their reply header in a block that is followed by the original, as
// siblings, so everything from here to the end is the quote.
const CUT_IDS = new Set(['divrplyfwdmsg', 'appendsrc', 'appendonsend'])
const PARAGRAPH = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'table', 'pre', 'blockquote'])
const LINE = new Set(['div', 'li', 'tr', 'section', 'article', 'header', 'footer', 'dl', 'dt', 'dd', 'center'])

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™', bull: '•', middot: '·',
}

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (whole, name: string) => {
    if (name[0] !== '#') return NAMED[name.toLowerCase()] ?? whole
    const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ''
  })
}

// A tag, with quoted attribute values allowed to hold ">". The alternatives start with different
// characters, so a failed match gives up at once instead of backtracking.
const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g
const ATTR = /\b(class|id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi

function attrsOf(raw: string): { class: string; id: string } {
  const out = { class: '', id: '' }
  for (const m of raw.matchAll(ATTR)) out[m[1].toLowerCase() as 'class' | 'id'] = m[2] ?? m[3] ?? m[4] ?? ''
  return out
}

function htmlToText(input: string): string {
  const html = input.slice(0, INPUT_MAX * 2).replace(/<!--[\s\S]*?-->/g, '').replace(/<!--[\s\S]*$/, '')
  let out = ''
  const stack: string[] = []
  // The stack depth at which a dropped element began; text and tags inside it are ignored.
  let skipFrom: number | null = null
  let preDepth = 0

  // Makes sure the output ends with at least `n` line breaks, unless nothing has been written.
  const breakTo = (n: number) => {
    if (skipFrom !== null || out === '') return
    let have = 0
    while (have < n && out[out.length - 1 - have] === '\n') have += 1
    out += '\n'.repeat(n - have)
  }
  const write = (raw: string) => {
    if (skipFrom !== null || raw === '') return
    let text = decode(raw)
    if (preDepth === 0) {
      text = text.replace(/[ \t\r\n\f]+/g, ' ')
      if (out === '' || out.endsWith('\n') || out.endsWith(' ')) text = text.replace(/^ /, '')
    }
    out += text
  }

  let last = 0
  for (const m of html.matchAll(TAG)) {
    write(html.slice(last, m.index))
    last = m.index + m[0].length
    const closing = m[1] === '/'
    const name = m[2].toLowerCase()

    if (closing) {
      const at = stack.lastIndexOf(name)
      if (at === -1) continue
      stack.length = at
      if (skipFrom !== null && stack.length < skipFrom) skipFrom = null
      if (name === 'pre') preDepth = Math.max(0, preDepth - 1)
      if (PARAGRAPH.has(name)) breakTo(2)
      else if (LINE.has(name)) breakTo(1)
      continue
    }

    if (skipFrom === null) {
      const attrs = attrsOf(m[3])
      if (CUT_IDS.has(attrs.id.toLowerCase())) {
        last = html.length
        break
      }
      const dropped = HIDDEN.has(name) || name === 'blockquote' || QUOTE_CLASS.test(attrs.class)
      if (dropped && !VOID.has(name) && !m[3].trimEnd().endsWith('/')) {
        stack.push(name)
        skipFrom = stack.length
        continue
      }
    }
    if (VOID.has(name) || m[3].trimEnd().endsWith('/')) {
      if (name === 'br' && skipFrom === null) out += '\n'
      else if (name === 'hr') breakTo(2)
      continue
    }
    stack.push(name)
    if (skipFrom !== null) continue
    if (name === 'pre') preDepth += 1
    if (PARAGRAPH.has(name)) breakTo(2)
    else if (LINE.has(name)) breakTo(1)
    if (name === 'li') out += '- '
  }
  write(html.slice(last))
  return out
}

// --- Text ---

// Lines that begin a signature or an app's sign-off; they and what follows are dropped.
const SIGN_OFF = /^(--\s?$|Get Outlook for \w+|Sent from (my |Mail for |Outlook for |Yahoo Mail|Proton Mail|Samsung|a Galaxy)|Sent via |Sent with )/i

// Lines from our own mail, in case a client pasted it back without marking it as quoted.
const OUR_FOOTER = [
  /^Reply to this email to add a comment\.?$/i,
  /^Open in Under Wraps:/i,
  /^Stop emails about this idea:/i,
  /^Stop all email from Under Wraps:/i,
  /^You're getting this because (you follow this idea|you're down to give)/i,
  /^You.re getting this because you follow this idea or are down to give it\.?$/i,
]

// How mail apps stand in for a picture they did not keep: [image: name.png], [cid:...], cid:... .
const IMAGE_REF = /\[image:[^\]\n]*\]|\[cid:[^\]\n]*\]|\bcid:[^\s<>\])]+/gi

function tidy(text: string): string {
  const lines: string[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (SIGN_OFF.test(trimmed)) break
    if (OUR_FOOTER.some((p) => p.test(trimmed))) continue
    const bare = line.replace(IMAGE_REF, '').trimEnd()
    // A line that held only a picture reference leaves nothing behind, not a blank line.
    if (bare.trim() === '' && trimmed !== '') continue
    lines.push(bare)
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function parseReply(body: { text: string | null; html: string | null }): string {
  const text = body.text?.trim() ? body.text : body.html ? htmlToText(body.html) : ''
  const clean = text
    .slice(0, INPUT_MAX)
    .replace(LONE_SURROGATE, '\ufffd')
    .replace(/\r\n?/g, '\n')
    .replace(UNSAFE, '')
  if (clean.trim() === '') return ''
  return tidy(new EmailReplyParser().read(clean).getVisibleText())
}
