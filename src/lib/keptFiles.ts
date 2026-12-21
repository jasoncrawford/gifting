// Chosen photos are kept with a draft as their bytes, not as File objects: Safari in a private window
// (and Playwright's WebKit) won't store a File or Blob in IndexedDB, and refuses the whole draft with it.

type StoredFile = { keptFile: true; name: string; type: string; lastModified: number; bytes: ArrayBuffer }

const isPlain = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && Object.getPrototypeOf(x) === Object.prototype
const isStoredFile = (x: unknown): x is StoredFile => isPlain(x) && x.keptFile === true && x.bytes instanceof ArrayBuffer

// A copy of `value` that any browser can store, its files read into bytes.
export async function toStorable(value: unknown): Promise<unknown> {
  if (value instanceof File) {
    return { keptFile: true, name: value.name, type: value.type, lastModified: value.lastModified, bytes: await value.arrayBuffer() } satisfies StoredFile
  }
  if (Array.isArray(value)) return Promise.all(value.map(toStorable))
  if (isPlain(value)) return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([k, v]) => [k, await toStorable(v)])))
  return value
}

// What toStorable stored, its files made files again.
export function fromStorable(value: unknown): unknown {
  if (isStoredFile(value)) return new File([value.bytes], value.name, { type: value.type, lastModified: value.lastModified })
  if (Array.isArray(value)) return value.map(fromStorable)
  if (isPlain(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromStorable(v)]))
  return value
}
