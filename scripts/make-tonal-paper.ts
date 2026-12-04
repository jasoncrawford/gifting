// Makes the tonal papers in public/paper/tonal from the full-color ones in public/paper:
// the same motifs, each redrawn as a lighter or darker shade of the paper's ground color.
// Run after changing a paper: npx tsx scripts/make-tonal-paper.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SOURCE = 'public/paper'
const TARGET = join(SOURCE, 'tonal')
// How far, in HSL lightness points, a motif sits from the ground.
const LIGHTER = 9
const DARKER = 8

type Hsl = { h: number; s: number; l: number }

function toHsl(hex: string): Hsl {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l: l * 100 }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return { h: h * 60, s: s * 100, l: l * 100 }
}

function toHex({ h, s, l }: Hsl): string {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100)
  const f = (n: number) => {
    const k = (n + h / 30) % 12
    const c = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    return Math.round(c * 255).toString(16).padStart(2, '0')
  }
  return `#${f(0)}${f(8)}${f(4)}`.toUpperCase()
}

// Relative luminance, so "lighter than the ground" matches what the eye sees.
function luminance(hex: string): number {
  return [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
}

mkdirSync(TARGET, { recursive: true })
for (const file of readdirSync(SOURCE).filter((f) => f.endsWith('.svg'))) {
  const svg = readFileSync(join(SOURCE, file), 'utf8')
  const ground = svg.match(/<rect[^>]*fill="(#[0-9A-Fa-f]{6})"/)![1].toUpperCase()
  const base = toHsl(ground)
  const shade = (color: string) => {
    if (color.toUpperCase() === ground) return ground
    const lighter = luminance(color) > luminance(ground)
    const l = Math.max(4, Math.min(96, base.l + (lighter ? LIGHTER : -DARKER)))
    return toHex({ ...base, l })
  }
  writeFileSync(join(TARGET, file), svg.replace(/#[0-9A-Fa-f]{6}/g, shade))
}
