// What people are called around the app. A person has one full name, as typed, and may say what they go by.
// Without that, they go by the first word of their name. On an event, two people who would go by the same
// thing get a last initial, or their full name when even that would not tell them apart.

const words = (name: string): string[] => name.trim().split(/\s+/).filter(Boolean)

export function shortNameOf(name: string, goesBy: string | null | undefined): string {
  return goesBy?.trim() || (words(name)[0] ?? '')
}

// What to keep for "goes by": nothing when it says no more than the first word of the name.
export function storedShortName(name: string, goesBy: string): string | null {
  const trimmed = goesBy.trim()
  return !trimmed || trimmed === words(name)[0] ? null : trimmed
}

type Named = { id: string; name: string; shortName: string }

// What to call each of these people, who are seen together (everyone on an event), by id.
export function labelsFor(people: Named[]): Map<string, string> {
  const key = (s: string) => s.trim().toLowerCase()
  const groups = new Map<string, Named[]>()
  for (const person of people) {
    const base = person.shortName || person.name
    groups.set(key(base), [...(groups.get(key(base)) ?? []), person])
  }
  const labels = new Map<string, string>()
  // A label already someone's own can't be given to anyone else.
  const taken = new Set<string>()
  for (const [k, group] of groups) if (group.length === 1) taken.add(k)

  for (const group of groups.values()) {
    if (group.length === 1) {
      labels.set(group[0].id, group[0].shortName || group[0].name)
      continue
    }
    const initialed = group.map((person) => {
      const base = person.shortName || person.name
      const all = words(person.name)
      const last = all.length > 1 ? all[all.length - 1] : null
      return last && key(last) !== key(base) ? `${base} ${[...last][0].toUpperCase()}.` : null
    })
    group.forEach((person, i) => {
      const label = initialed[i]
      const unique = label !== null && !taken.has(key(label)) && initialed.filter((l) => l !== null && key(l) === key(label)).length === 1
      labels.set(person.id, unique ? label : person.name.trim())
    })
  }
  return labels
}
