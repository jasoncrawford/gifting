// Where the web addresses are in a comment. The page and the emails both use this, so they agree.
// http and https only. Everything else stays text; the caller escapes whatever it prints.
export type LinkSegment = string | { href: string; text: string }

const ADDRESS = /(?<![\w/])https?:\/\/[^\s<>"'`]+/gi
const TRAILING = /[.,;:!?'")\]}]$/
const PAIRS: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

// Drops sentence punctuation from the end of a match, but keeps a closing bracket that has its opener inside.
function trimmed(match: string): string {
  let end = match
  while (end && TRAILING.test(end)) {
    const last = end.at(-1)!
    const opener = PAIRS[last]
    // A closer with an opener to match belongs to the address, as in a wiki page name.
    if (opener && end.split(opener).length >= end.split(last).length) break
    end = end.slice(0, -1)
  }
  return end
}

function hrefOf(text: string): string | null {
  try {
    const url = new URL(text)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

export function linkSegments(text: string): LinkSegment[] {
  const parts: LinkSegment[] = []
  let from = 0
  for (const found of text.matchAll(ADDRESS)) {
    const address = trimmed(found[0])
    const href = hrefOf(address)
    if (!href) continue
    if (found.index > from) parts.push(text.slice(from, found.index))
    parts.push({ href, text: address })
    from = found.index + address.length
  }
  if (from < text.length) parts.push(text.slice(from))
  return parts
}
