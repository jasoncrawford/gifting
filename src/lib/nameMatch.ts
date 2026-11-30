// How well a name matches what was typed, best first: the whole name, its start, the start of a
// later word (the surname in "Jo Smith"), then anywhere. Null when the name doesn't contain it.
function rank(name: string, query: string): number | null {
  const n = name.trim().toLowerCase()
  if (n === query) return 0
  if (n.startsWith(query)) return 1
  if (n.split(/[\s-]+/).some((word) => word.startsWith(query))) return 2
  if (n.includes(query)) return 3
  return null
}

// The items whose names contain the query, ignoring case, ranked as above. Within a rank the
// given order is kept. A blank query matches nothing.
export function matchByName<T extends { name: string }>(items: T[], query: string): T[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  return items
    .map((item, index) => ({ item, index, rank: rank(item.name, q) }))
    .filter((m): m is { item: T; index: number; rank: number } => m.rank !== null)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((m) => m.item)
}
