import { createElement, type ReactNode } from 'react'

// http and https addresses only. Everything else stays text, and nothing here is ever HTML:
// React escapes the strings it is given.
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

// Comment text as React nodes: plain strings, with web addresses made into links.
export function linkify(text: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let from = 0
  for (const found of text.matchAll(ADDRESS)) {
    const address = trimmed(found[0])
    const href = hrefOf(address)
    if (!href) continue
    if (found.index > from) nodes.push(text.slice(from, found.index))
    nodes.push(
      createElement('a', { key: found.index, href, target: '_blank', rel: 'noopener nofollow' }, address),
    )
    from = found.index + address.length
  }
  if (from < text.length) nodes.push(text.slice(from))
  return nodes
}
