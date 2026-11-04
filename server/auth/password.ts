import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

const KEY_LEN = 64
const MIN_KEY_LEN = 16
const MIN_SALT_LEN = 8
const N = 2 ** 15
const R = 8
const P = 1

type Params = { N: number; r: number; p: number }

function derive(password: string, salt: Buffer, len: number, { N, r, p }: Params): Promise<Buffer> {
  // maxmem must cover 128 * N * r bytes, with headroom.
  return new Promise((resolve, reject) =>
    scrypt(password, salt, len, { N, r, p, maxmem: 256 * N * r }, (err, key) => (err ? reject(err) : resolve(key))),
  )
}

// scrypt$N=<n>,r=<r>,p=<p>$<salt>$<key>: the parameters travel with the hash so they can be raised later.
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await derive(password, salt, KEY_LEN, { N, r: R, p: P })
  return `scrypt$N=${N},r=${R},p=${P}$${salt.toString('base64')}$${key.toString('base64')}`
}

function parse(stored: string): { params: Params; salt: Buffer; key: Buffer } | null {
  const [scheme, spec, salt, key, extra] = stored.split('$')
  if (scheme !== 'scrypt' || !spec || !salt || !key || extra !== undefined) return null
  const m = /^N=(\d+),r=(\d+),p=(\d+)$/.exec(spec)
  if (!m) return null
  const params = { N: Number(m[1]), r: Number(m[2]), p: Number(m[3]) }
  // Powers of two only, and bounded so a stored value can't demand unbounded work.
  if (params.N < 2 ** 14 || params.N > 2 ** 17 || (params.N & (params.N - 1)) !== 0) return null
  if (params.r < 1 || params.r > 16 || params.p < 1 || params.p > 4) return null
  const saltBytes = Buffer.from(salt, 'base64')
  const keyBytes = Buffer.from(key, 'base64')
  if (saltBytes.length < MIN_SALT_LEN || keyBytes.length < MIN_KEY_LEN) return null
  return { params, salt: saltBytes, key: keyBytes }
}

// A stand-in to compare against when there is no hash, so a wrong address costs
// the same work as a wrong password.
const DUMMY = hashPassword('not-a-real-password')

export async function verifyPassword(stored: string | null, password: string): Promise<boolean> {
  const parsed = parse(stored ?? (await DUMMY))
  if (!parsed) return false
  const actual = await derive(password, parsed.salt, parsed.key.length, parsed.params)
  return timingSafeEqual(actual, parsed.key) && stored !== null
}
