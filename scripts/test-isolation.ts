import { createHash } from 'node:crypto'
import path from 'node:path'

// What keeps one checkout's test runs apart from another's on the same machine, all sharing one
// local Supabase: a prefix for the test schemas, and the ports of the browser tests' servers.
// Outside CI, each checkout gets its own, derived from its path; settings in the environment win.
// In CI (one checkout per machine) they keep fixed defaults.

type Env = Record<string, string | undefined>

const REPO_ROOT = path.resolve(import.meta.dirname, '..')

// A short hash of the checkout's path, in lowercase hex.
function checkoutHash(root: string): string {
  return createHash('sha256').update(root).digest('hex').slice(0, 6)
}

// Ports for the browser tests' servers outside CI: an even web port and the odd one after it.
const PORT_BASE = 4100
const PORT_PAIRS = 450 // 4100-4999

// "test" followed by lowercase letters and digits. Starting with "test" means no prefix can name an
// app schema (public, auth, storage, ...); having no underscore means one prefix's schemas never
// look like another prefix's numbered ones, so dropping stale "<prefix>_N" schemas stays in its lane.
const PREFIX = /^test[a-z0-9]*$/

export function testSchemaPrefix(env: Env = process.env, root: string = REPO_ROOT): string {
  const prefix = env.TEST_SCHEMA_PREFIX || (env.CI ? 'test' : `test${checkoutHash(root)}`)
  if (!PREFIX.test(prefix)) {
    throw new Error(`TEST_SCHEMA_PREFIX must be "test" followed by lowercase letters or digits, not "${prefix}"`)
  }
  return prefix
}

// The browser tests use the schema named by the prefix itself; the server tests use <prefix>_N, one per worker.
export function serverTestSchemas(prefix: string, workers: number): string[] {
  return Array.from({ length: workers }, (_, i) => `${prefix}_${i + 1}`)
}

// Whether a schema name is one the test setup may drop and rebuild.
export function isTestSchema(name: string): boolean {
  return /^test[a-z0-9]*(_[0-9]+)?$/.test(name)
}

// Whether a schema is one of a prefix's own: the browser tests' <prefix>, or a server test's <prefix>_N.
export function isOwnTestSchema(name: string, prefix: string): boolean {
  return name === prefix || (name.startsWith(`${prefix}_`) && /^[0-9]+$/.test(name.slice(prefix.length + 1)))
}

export function e2eServers(env: Env = process.env, root: string = REPO_ROOT) {
  const base = env.CI ? 3100 : PORT_BASE + 2 * (parseInt(checkoutHash(root), 16) % PORT_PAIRS)
  const webPort = port(env, 'E2E_WEB_PORT', base)
  const apiPort = port(env, 'E2E_API_PORT', base + 1)
  return { webPort, apiPort, web: `http://localhost:${webPort}`, api: `http://localhost:${apiPort}` }
}

function port(env: Env, name: string, fallback: number): number {
  const value = env[name]
  if (!value) return fallback
  const n = Number(value)
  if (!/^[0-9]+$/.test(value) || n < 1 || n > 65535) throw new Error(`${name} must be a port number, not "${value}"`)
  return n
}
