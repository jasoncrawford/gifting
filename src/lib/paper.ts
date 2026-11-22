import type { PaperPattern } from '../components/Paper'

// Holiday paper is keyed by kind: stars for Christmas, confetti for Valentine's Day and
// birthdays, flowers for Mother's Day, arcs for Father's Day, clouds for anniversaries.
const PAPER: Record<string, PaperPattern> = {
  christmas: 'stars',
  valentines: 'confetti',
  mothers_day: 'flowers',
  fathers_day: 'arcs',
  birthday: 'confetti',
  anniversary: 'clouds',
}

const PATTERNS: PaperPattern[] = ['stars', 'confetti', 'flowers', 'arcs', 'clouds']

const RIBBONS = [
  { ribbon: 'var(--ribbon)', knot: 'var(--ribbon-text)' },
  { ribbon: 'var(--mint)', knot: 'var(--pine)' },
  { ribbon: 'var(--butter)', knot: '#e8b72e' },
  { ribbon: 'var(--pink)', knot: 'var(--ribbon)' },
]

// Stable for an id, so a thing keeps its paper and ribbon.
const hash = (id: string) => [...id].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7)

export const paperFor = (kind: string): PaperPattern => PAPER[kind] ?? 'stars'
// For a person's card, where there is no kind to key on.
export const paperForId = (id: string): PaperPattern => PATTERNS[hash(id) % PATTERNS.length]
export const ribbonFor = (id: string) => RIBBONS[hash(id) % RIBBONS.length]
