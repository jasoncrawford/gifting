import { env } from '../../env.js'
import { avatarColorIndex } from '../../../shared/avatar.js'
import { linkSegments } from '../../../shared/linkify.js'

// The shell every email shares: inline-styled tables, 600px at most, readable with images off.
// Mail apps ignore web fonts and most CSS, so each style sits on its element, the fonts fall back
// to the system's sans-serif, and the wrapping-paper band is plain colour cells.

// The spec's tokens, repeated here because email can't read the app's stylesheet.
const INK = '#17302B'
const PINE = '#0F5C4D'
const MUTED = '#48605A'
const GROUND = '#F3F7F5'
const LINE = '#E2EAE6'
const SOFT_PINK = '#FFF1F5'
const PAPER = ['#FF8FAE', '#D8CBF8', '#A9E8D2', '#B9E0FA', '#FFD35C']
const BODY_FONT = "Figtree, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"
const HEAD_FONT = "'Bricolage Grotesque', 'Trebuchet MS', 'Segoe UI', Helvetica, Arial, sans-serif"

// A piece of an email in both forms. The same pieces build the html and the text.
export type Part = { html: string; text: string }

// Text for an html body or attribute. Apostrophes stay as they are: every attribute here is double-quoted.
export const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const LINK_STYLE = `color:${PINE};text-decoration:underline`

export function link(label: string, url: string): string {
  return `<a href="${esc(url)}" style="${LINK_STYLE}">${esc(label)}</a>`
}

// A user's text as html: escaped, with line breaks kept and http(s) addresses linked.
export function richText(text: string): string {
  return linkSegments(text)
    .map((part) =>
      typeof part === 'string'
        ? esc(part).replace(/\r?\n/g, '<br>')
        : `<a href="${esc(part.href)}" target="_blank" rel="noopener nofollow" style="${LINK_STYLE}">${esc(part.text)}</a>`,
    )
    .join('')
}

const CELL = `font-family:${BODY_FONT};font-size:16px;line-height:1.5;color:${INK};word-break:break-word;overflow-wrap:anywhere`

export function paragraph(text: string, o: { muted?: boolean; bold?: boolean } = {}): Part {
  const style = `margin:0;${o.muted ? `font-size:14px;color:${MUTED};` : ''}${o.bold ? 'font-weight:600;' : ''}`
  return { html: `<p style="${style}">${esc(text)}</p>`, text }
}

export function heading(text: string): Part {
  return {
    html: `<h1 style="margin:0;font-family:${HEAD_FONT};font-weight:700;font-size:22px;line-height:1.3;color:${INK}">${esc(text)}</h1>`,
    text,
  }
}

// A row of two cells: what it is on the left, a short link on the right. Narrow screens keep the
// link beside it, as it is one word or two.
const split = (left: string, right: string, valign: 'top' | 'middle' = 'top'): string =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>` +
  `<td valign="${valign}" style="${CELL}">${left}</td>` +
  (right ? `<td valign="${valign}" align="right" style="${CELL};width:1%;white-space:nowrap;padding-left:12px">${right}</td>` : '') +
  `</tr></table>`

// A link that sits beside a title: small, with padding to make it easier to hit.
const sideLink = (label: string, url: string): string =>
  `<a href="${esc(url)}" style="display:inline-block;padding:1px 0 1px 8px;font-size:14px;font-weight:600;line-height:20px;color:${PINE};text-decoration:underline">${esc(label)}</a>`

// One entry in a list: a bold title with a link beside it, then, at full width, one muted line of what happened, and quoted
// lines under that. The status and quotes are given in both forms already escaped for html.
export type ListItem = { title: string; status: Part | null; quotes: Part[]; action: { label: string; url: string } | null }

function listItem({ title, status, quotes, action }: ListItem, first: boolean): Part {
  const lines =
    (status ? `<div style="font-size:14px;line-height:1.45;color:${MUTED}">${status.html}</div>` : '') +
    quotes.map((q) => `<div style="margin-top:4px;font-size:15px;line-height:1.45">${q.html}</div>`).join('')
  return {
    html:
      `<div style="padding:${first ? '8px' : '12px'} 0 12px;${first ? '' : `border-top:1px solid ${LINE}`}">` +
      split(`<div style="font-weight:600;line-height:1.35">${esc(title)}</div>`, action ? sideLink(action.label, action.url) : '') +
      lines +
      `</div>`,
    text: [title, ...(status ? [`  ${status.text}`] : []), ...quotes.map((q) => `  ${q.text}`), ...(action ? [`  ${action.label}: ${action.url}`] : [])].join('\n'),
  }
}

// A person's avatar, as on the web: their photo, or else their initial on the color the web draws them in
// (mail apps don't draw the web's svg face). The photo's alt text is the initial too, so with images off it
// still reads. Hidden from screen readers, as their name is beside it.
function avatar(person: { id: string; name: string; photoUrl: string | null }, size: number): string {
  const color = PAPER[avatarColorIndex(person.id)]
  const inner = person.photoUrl
    ? `<img src="${esc(person.photoUrl)}" alt="${esc(initial(person.name))}" width="${size}" height="${size}" style="display:block;width:${size}px;height:${size}px;border:0;border-radius:${size / 2}px;object-fit:cover">`
    : esc(initial(person.name))
  return (
    `<table role="presentation" aria-hidden="true" cellpadding="0" cellspacing="0" border="0"><tr>` +
    `<td width="${size}" height="${size}" align="center" valign="middle" bgcolor="${color}" style="width:${size}px;height:${size}px;border-radius:${size / 2}px;background:${color};font-family:${BODY_FONT};font-size:${Math.round(size * 0.45)}px;font-weight:700;line-height:${size}px;color:${INK}">${inner}</td>` +
    `</tr></table>`
  )
}

// A group of list items under a person: their avatar and name, an optional link beside them, then the items.
// `textLabel` is how the link reads in the plain text, where it stands at the end without its heading.
export function listSection(o: {
  person: { id: string; name: string; photoUrl: string | null }
  action: { label: string; textLabel: string; url: string } | null
  items: ListItem[]
}): Part {
  const title = o.person.name
  const head =
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>` +
    `<td valign="middle" style="padding-right:10px">${avatar(o.person, 30)}</td>` +
    `<td valign="middle" style="${CELL};font-family:${HEAD_FONT};font-weight:700;font-size:18px;line-height:1.3">${esc(title)}</td>` +
    `</tr></table>`
  const items = o.items.map((it, i) => listItem(it, i === 0))
  return {
    html:
      `<div style="padding-bottom:6px;border-bottom:2px solid ${INK}">${split(head, o.action ? sideLink(o.action.label, o.action.url) : '', 'middle')}</div>` +
      items.map((i) => i.html).join(''),
    text: [`${title}\n${'='.repeat([...title].length)}`, ...items.map((i) => i.text), ...(o.action ? [`${o.action.textLabel}: ${o.action.url}`] : [])].join('\n\n'),
  }
}

// The one-line secrecy message on a soft pink ground.
export function notice(text: string): Part {
  return {
    html: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="${SOFT_PINK}" style="background:${SOFT_PINK};border-radius:12px;padding:10px 14px;${CELL};font-weight:500">${esc(text)}</td></tr></table>`,
    text,
  }
}

// A bulletproof button: the colour is on the cell, so it shows even where the link's padding doesn't.
export function button(label: string, url: string): Part {
  return {
    html: `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="${PINE}" style="background:${PINE};border-radius:24px"><a href="${esc(url)}" style="display:inline-block;min-height:20px;padding:14px 24px;font-family:${BODY_FONT};font-size:16px;font-weight:600;line-height:20px;color:#FFFFFF;text-decoration:none">${esc(label)}</a></td></tr></table>`,
    text: `${label}: ${url}`,
  }
}

// A one-time code, large and spaced so it is easy to read and type. Copying it gives the digits alone.
export function code(value: string): Part {
  return {
    html: `<p style="margin:0;font-family:${BODY_FONT};font-size:30px;font-weight:700;letter-spacing:6px;line-height:1.2;color:${INK}">${esc(value)}</p>`,
    text: `Code: ${value}`,
  }
}

const initial = (name: string): string => ([...name.trim()][0] ?? '?').toUpperCase()
const tint = (name: string): string => PAPER[[...name].reduce((n, c) => n + c.codePointAt(0)!, 0) % PAPER.length]

// An avatar initial beside a line of text. Decorative, so it is hidden from screen readers.
export function byline(name: string, action: string, bodyHtml: string, bodyText: string): Part {
  return {
    html:
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>` +
      `<td width="40" valign="top" style="width:40px;padding-right:12px"><table role="presentation" aria-hidden="true" cellpadding="0" cellspacing="0" border="0"><tr><td width="40" height="40" align="center" valign="middle" bgcolor="${tint(name)}" style="width:40px;height:40px;border-radius:20px;background:${tint(name)};font-family:${BODY_FONT};font-size:16px;font-weight:700;color:${INK}">${esc(initial(name))}</td></tr></table></td>` +
      `<td valign="top" style="${CELL}"><strong>${esc(name)} ${esc(action)}</strong><div style="margin-top:2px">${bodyHtml}</div></td>` +
      `</tr></table>`,
    text: `${name} ${action}\n${bodyText}`,
  }
}

// A photo that still reads with images off: its alt text says whose it is, and it links to the full size.
export function photo(url: string, alt: string): Part {
  return {
    html: `<a href="${esc(url)}" style="${LINK_STYLE}"><img src="${esc(url)}" alt="${esc(alt)}" width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;border-radius:12px;font-family:${BODY_FONT};font-size:14px;color:${MUTED}"></a>`,
    text: `${alt}: ${url}`,
  }
}

// Why the mail came and how to stop it. Links are { label, url }.
export function footer(reason: string, links: { label: string; url: string }[] = []): Part {
  const html = [
    `<p style="margin:0;${`font-size:14px;color:${MUTED}`}">${esc(reason)}</p>`,
    ...links.map((l) => `<p style="margin:4px 0 0;font-size:14px;color:${MUTED}">${link(l.label, l.url)}</p>`),
  ].join('')
  return { html, text: [reason, ...links.map((l) => `${l.label}: ${l.url}`)].join('\n') }
}

export type Page = { title: string; preheader?: string; body: Part[]; footer?: Part }

export function page({ title, preheader, body, footer: foot }: Page): { html: string; text: string } {
  const band = PAPER.map((c) => `<td height="10" bgcolor="${c}" style="height:10px;background:${c};font-size:0;line-height:0">&nbsp;</td>`).join('')
  const rows = body
    .map((p) => `<tr><td style="padding:0 28px 18px;${CELL}">${p.html}</td></tr>`)
    .join('')
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">` +
    `<title>${esc(title)}</title></head>` +
    `<body style="margin:0;padding:0;background:${GROUND};${CELL}">` +
    (preheader
      ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${GROUND};font-size:1px;line-height:1px">${esc(preheader)}</div>`
      : '') +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${GROUND}" style="background:${GROUND}"><tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFF" style="width:100%;max-width:600px;background:#FFFFFF;border-radius:20px;overflow:hidden">` +
    `<tr><td style="padding:0"><table role="presentation" aria-hidden="true" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${band}</tr></table></td></tr>` +
    `<tr><td style="padding:20px 28px 16px;font-family:${HEAD_FONT};font-size:18px;font-weight:700;color:${PINE}">Under Wraps</td></tr>` +
    rows +
    (foot
      ? `<tr><td style="padding:14px 28px 24px;border-top:1px solid ${LINE};${CELL}">${foot.html}</td></tr>`
      : '') +
    `</table></td></tr></table></body></html>`
  const text = [...body.map((p) => p.text), ...(foot ? [`--\n${foot.text}`] : []), `Under Wraps: ${env.APP_URL}`].join('\n\n')
  return { html, text }
}
