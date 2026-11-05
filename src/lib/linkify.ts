import { createElement, type ReactNode } from 'react'
import { linkSegments } from '../../shared/linkify'

// Comment text as React nodes: plain strings, with web addresses made into links.
// Nothing here is ever HTML: React escapes the strings it is given.
export function linkify(text: string): ReactNode[] {
  return linkSegments(text).map((part, key) =>
    typeof part === 'string'
      ? part
      : createElement('a', { key, href: part.href, target: '_blank', rel: 'noopener nofollow' }, part.text),
  )
}
