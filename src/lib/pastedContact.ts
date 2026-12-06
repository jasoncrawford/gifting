// Reads one contact as mail apps copy it, `Jane Smith <jane@example.com>`, or a bare address.
// Returns null for anything else, so the paste goes in as typed.

const ADDRESS = /^[^\s@<>,"]+@[^\s@<>,"]+\.[^\s@<>,"]+$/
const NAMED = /^(.*?)\s*<([^<>]*)>$/

export function parsePastedContact(text: string): { name: string; email: string } | null {
  const t = text.trim()
  if (t.length > 500) return null
  if (ADDRESS.test(t)) return { name: '', email: t }
  const m = NAMED.exec(t)
  if (!m || !ADDRESS.test(m[2].trim())) return null
  let name = m[1].trim()
  const quoted = /^(["'])(.*)\1$/.exec(name)
  if (quoted) name = quoted[2].trim()
  // An unquoted comma or bracket means more than one contact, or something that isn't one.
  else if (/[,<>]/.test(name)) return null
  return { name, email: m[2].trim() }
}
