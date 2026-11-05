import EmailReplyParser from 'email-reply-parser'
import { hasTokenShape, scrubTokenLinks } from '../auth/token-links.js'

// Reads what the sender wrote in a reply: no quoted message, no signature, no markup. Pure, so the
// constructed fixtures in tests/fixtures/replies can pin it. The caller decides what an empty or
// overlong result means.

// Mail bodies are untrusted and the parser's cost grows with size, so nothing past these is read.
// They are far above the comment limit, and past them the reply counts as too long.
const TEXT_MAX = 200_000
const HTML_MAX = 1_000_000
// The reply parser's cost grows with the square of a line's length, and it only needs the start of a
// line to tell what kind it is. It is given this much of each, and the rest is put back after.
const LINE_SHOWN = 500

// Over the size cap, so the caller refuses it just as it does a comment that is too long.
export class ReplyTooLong extends Error {}

// Control characters other than tab and newline, plus the invisible characters that can disguise
// text or flip its direction. U+200C and U+200D stay: emoji sequences and several scripts need them.
const UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff\ue000\ue001]/g

// A half of an emoji, cut apart by the size limit or broken in transit, can't be stored.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

// --- HTML to text ---

const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'wbr', 'col', 'area', 'base', 'source', 'track', 'embed'])
// Content that is never the sender's words.
const HIDDEN = new Set(['script', 'style', 'head', 'title', 'template', 'noscript'])
// Mail apps mark the quoted original in these ways; the element and all it holds is dropped.
const QUOTE_CLASS = /(^|\s)(gmail_quote\S*|yahoo_quoted|protonmail_quote)(\s|$)/i
const QUOTE_IDS = new Set(['qt'])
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

// A tag, with quoted attribute values allowed to hold ">". An unquoted "<" ends the attempt, so text
// full of "<a " gives up at once at each one, and the bounds stop any single attempt running on.
const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9]{0,63})(?![a-zA-Z0-9])((?:"[^"]{0,100000}"|'[^']{0,100000}'|[^'"<>]){0,4000})>/g
const ATTR = /(?<![\w-])(class|id|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi
// <!DOCTYPE>, <?xml?>, <![if !mso]> and the like.
const DECLARATION = /<[!?][^<>]{0,4000}>/g

function attrsOf(raw: string): { class: string; id: string; src: string } {
  const out = { class: '', id: '', src: '' }
  for (const m of raw.matchAll(ATTR)) out[m[1].toLowerCase() as 'class' | 'id' | 'src'] = m[2] ?? m[3] ?? m[4] ?? ''
  return out
}

function withoutComments(html: string): string {
  let out = ''
  let from = 0
  for (;;) {
    const open = html.indexOf('<!--', from)
    if (open === -1) return out + html.slice(from)
    out += html.slice(from, open)
    const close = html.indexOf('-->', open + 4)
    // An unclosed comment hides the rest, as it does in a browser.
    if (close === -1) return out
    from = close + 3
  }
}

// Takes off the "On Tue, Ruth wrote:" that sits just above a quote, outside its markup.
function withoutAttribution(text: string): string {
  const end = text.trimEnd()
  const start = end.lastIndexOf('\n') + 1
  return /^On .{0,300} wrote:$/.test(end.slice(start)) ? text.slice(0, start) : text
}

// A content id as an img src or an attachment writes it: with or without brackets, in any case.
export const cidKey = (value: string): string => value.trim().replace(/^<|>$/g, '').toLowerCase()

// What a person sees of a message: its text, and the inline pictures outside the quoted part.
function readHtml(input: string): { text: string; cids: Set<string> } {
  const html = withoutComments(input).replace(DECLARATION, '')
  let out = ''
  const cids = new Set<string>()
  // The dropped element being passed over, and how many of its own name are open. Only that element's
  // own close ends it: a stray close of something outside must not bring the quote back into view.
  let skip: { name: string; depth: number } | null = null
  let preDepth = 0

  // Makes sure the output ends with at least `n` line breaks, unless nothing has been written.
  const breakTo = (n: number) => {
    if (out === '') return
    let have = 0
    while (have < n && out[out.length - 1 - have] === '\n') have += 1
    out += '\n'.repeat(n - have)
  }
  const write = (raw: string) => {
    if (raw === '') return
    let text = decode(raw)
    if (preDepth === 0) {
      text = text.replace(/[ \t\r\n\f]+/g, ' ')
      if (out === '' || out.endsWith('\n') || out.endsWith(' ')) text = text.replace(/^ /, '')
    }
    out += text
  }

  let last = 0
  for (const m of html.matchAll(TAG)) {
    if (!skip) write(html.slice(last, m.index))
    last = m.index + m[0].length
    const closing = m[1] === '/'
    const name = m[2].toLowerCase()
    const selfClosed = VOID.has(name) || m[3].trimEnd().endsWith('/')

    if (skip) {
      if (name === skip.name) {
        if (closing) skip.depth -= 1
        else if (!selfClosed) skip.depth += 1
        if (skip.depth === 0) {
          skip = null
          breakTo(1)
        }
      }
      continue
    }

    if (closing) {
      if (name === 'pre') preDepth = Math.max(0, preDepth - 1)
      if (PARAGRAPH.has(name)) breakTo(2)
      else if (LINE.has(name)) breakTo(1)
      continue
    }

    const attrs = attrsOf(m[3])
    if (CUT_IDS.has(attrs.id.toLowerCase())) {
      last = html.length
      break
    }
    if (HIDDEN.has(name) || name === 'blockquote' || QUOTE_CLASS.test(attrs.class) || QUOTE_IDS.has(attrs.id.toLowerCase())) {
      if (!selfClosed) skip = { name, depth: 1 }
      if (!HIDDEN.has(name)) out = withoutAttribution(out)
      continue
    }
    if (name === 'img' && /^cid:/i.test(attrs.src)) cids.add(cidKey(attrs.src.slice(4)))
    if (selfClosed) {
      if (name === 'br') out += '\n'
      else if (name === 'hr') breakTo(2)
      continue
    }
    if (name === 'pre') preDepth += 1
    if (PARAGRAPH.has(name)) breakTo(2)
    else if (LINE.has(name)) breakTo(1)
    if (name === 'li') out += '- '
  }
  if (!skip) write(html.slice(last))
  return { text: out, cids }
}

// The content ids of the inline pictures left once the quoted part is gone.
export function visibleCids(html: string | null): Set<string> {
  return html ? readHtml(html.slice(0, HTML_MAX)).cids : new Set()
}

// --- Text ---

// Whole lines that begin a signature or an app's sign-off; they and what follows are dropped. Only
// these exact forms, with nothing after them, since "Sent via UPS yesterday" is someone talking.
const SIGN_OFF = new RegExp(
  '^(?:--' +
    '|Get Outlook for (?:iOS|Android|Mac|Windows)' +
    '|Sent from my (?:iPhone|iPad|iPod(?: touch)?|Mac|MacBook|Android(?: (?:phone|device))?|BlackBerry[\\w ]{0,30}|Pixel[\\w ]{0,20}|mobile device|phone|smartphone' +
    '|(?:Verizon,? |T-Mobile |AT&T |Sprint )?(?:Samsung )?(?:Galaxy|device)[\\w -]{0,40})' +
    '|Sent from (?:Mail for Windows(?: \\d+)?|Outlook(?: for (?:iOS|Android|Mac|Windows))?|Yahoo Mail(?: (?:for|on) (?:iPhone|iPad|Android))?|Proton ?Mail(?: (?:mobile|for (?:iOS|Android)))?|a Galaxy|AOL Mobile Mail|Superhuman)' +
    '|Sent with (?:Proton ?Mail(?: secure email)?|Spark)' +
    ')[.!]?$',
  'i',
)

// The first line of our own mail, however a mail app quoted or rewrote it: it and all below it go,
// because what follows is ours and holds links that sign the reader in. A label may be followed by
// ":", by "<url>", by " <url>" or by nothing at all, as when HTML became text.
const QUOTE_PREFIX = String.raw`^[\s>|*_[(]*`
const OUR_MAIL = [
  new RegExp(String.raw`${QUOTE_PREFIX}Reply\s+to\s+this\s+email\s+to\s+add\s+a\s+comment`, 'i'),
  new RegExp(String.raw`${QUOTE_PREFIX}(?:Open\s+in\s+Under\s+Wraps|Stop\s+emails\s+about\s+this\s+idea|Stop\s+all\s+email\s+from\s+Under\s+Wraps)(?:$|[:<\s\]*_)])`, 'i'),
  new RegExp(String.raw`${QUOTE_PREFIX}You.re\s+getting\s+this\s+because\s+(?:you\s+follow\s+this\s+idea|you.re\s+down\s+to\s+give)`, 'i'),
]

// How mail apps stand in for a picture they did not keep: [image: name.png], [cid:...], cid:... .
const IMAGE_REF = /\[image:[^\][\n]{0,500}\]|\[cid:[^\][\n]{0,500}\]|\bcid:[^\s<>\])]{1,500}/gi

function tidy(text: string): string {
  const lines: string[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (SIGN_OFF.test(trimmed) || OUR_MAIL.some((p) => p.test(line))) break
    const bare = line.replace(IMAGE_REF, '').trimEnd()
    // A line that held only a picture reference leaves nothing behind, not a blank line.
    if (bare.trim() === '' && trimmed !== '') continue
    lines.push(bare)
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

// The part of the message the parser keeps, with long lines held back from it behind private-use
// marks, which the sender can't have typed because UNSAFE removes them first.
function visibleText(clean: string): string {
  const held: string[] = []
  const shortened = clean
    .split('\n')
    .map((line) => {
      if (line.length <= LINE_SHOWN) return line
      held.push(line.slice(LINE_SHOWN))
      return `${line.slice(0, LINE_SHOWN)}\ue000${held.length - 1}\ue001`
    })
    .join('\n')
  return new EmailReplyParser().read(shortened).getVisibleText().replace(/\ue000(\d+)\ue001/g, (_, i: string) => held[Number(i)])
}

// What the sender wrote, or '' if there is nothing to post. `refused` means something token-shaped
// was left in it, so nothing from this message may be posted. Throws ReplyTooLong past the size cap.
export function readReply(body: { text: string | null; html: string | null }): { body: string; refused: boolean } {
  const useText = !!body.text?.trim()
  if (useText ? body.text!.length > TEXT_MAX : (body.html?.length ?? 0) > HTML_MAX) throw new ReplyTooLong()
  const text = useText ? body.text! : body.html ? readHtml(body.html).text : ''
  if (text.length > TEXT_MAX) throw new ReplyTooLong()
  const clean = text
    .replace(LONE_SURROGATE, '\ufffd')
    .replace(/\r\n?/g, '\n')
    .replace(UNSAFE, '')
  if (clean.trim() === '') return { body: '', refused: false }
  // Last, and not relying on anything above having understood the mail: nothing that signs someone
  // in is ever posted, and if something token-shaped is left over, the whole reply is refused.
  const scrubbed = scrubTokenLinks(tidy(visibleText(clean)))
  return hasTokenShape(scrubbed) ? { body: '', refused: true } : { body: scrubbed, refused: false }
}

export const parseReply = (body: { text: string | null; html: string | null }): string => readReply(body).body
