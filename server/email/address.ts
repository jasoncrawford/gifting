// Reads the addresses out of a header such as From or To: display names (quoted or not), angle
// brackets, comments and groups. Only plain addresses come back, lowercased. Null means some part of
// the value was not an address we can trust, so a caller that needs exactly one can refuse.

const ADDRESS = /^[^\s@<>()[\]",;:\\]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i
const MAX_LENGTH = 2000

type Scanned = { addresses: string[]; group: boolean }

function scan(value: string): Scanned | null {
  if (value.length > MAX_LENGTH) return null
  let group = false
  let angles = 0
  const segments: string[] = []
  let current = ''
  let quoted = false
  let angle = false
  let comment = 0
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (quoted) {
      if (ch === '\\') i += 1
      else if (ch === '"') quoted = false
      current += ch === '\\' ? '' : ch
      continue
    }
    if (comment > 0) {
      if (ch === '\\') i += 1
      else if (ch === '(') comment += 1
      else if (ch === ')') comment -= 1
      continue
    }
    if (ch === '"') {
      quoted = true
      current += ch
    } else if (ch === '(') {
      comment = 1
    } else if (ch === '<' && !angle) {
      angle = true
      // Two bracketed addresses in one entry: which one counts would be anyone's guess.
      angles += 1
      if (angles > 1) return null
      current += ch
    } else if (ch === '>' && angle) {
      angle = false
      current += ch
    } else if (!angle && (ch === ',' || ch === ';')) {
      segments.push(current)
      current = ''
      angles = 0
    } else if (!angle && ch === ':') {
      // A group name, "Team: a@x.test, b@x.test;". The members are the addresses.
      current = ''
      angles = 0
      group = true
    } else {
      current += ch
    }
  }
  if (quoted || angle || comment > 0) return null
  segments.push(current)

  const out: string[] = []
  for (const segment of segments) {
    const trimmed = segment.trim()
    if (trimmed === '') continue
    const inside = /<([^<>]*)>\s*$/.exec(trimmed)
    const address = (inside ? inside[1] : trimmed).trim()
    if (!ADDRESS.test(address)) return null
    out.push(address.toLowerCase())
  }
  return { addresses: out, group }
}

export function parseAddresses(value: string): string[] | null {
  return scan(value)?.addresses ?? null
}

// The one address a From header names, or null. Group syntax is refused: "mallory@evil.test:
// ruth@example.com" must not read as Ruth.
export function parseSender(value: string): string | null {
  const scanned = scan(value)
  return scanned && !scanned.group && scanned.addresses.length === 1 ? scanned.addresses[0] : null
}
