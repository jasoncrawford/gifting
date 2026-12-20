// What keeps one checkout's test runs apart from another's on the same machine, all sharing one
// local Supabase: a prefix for the test schemas, and the ports of the browser tests' servers.
// Each checkout (or agent) that runs tests alongside others sets its own.

type Env = Record<string, string | undefined>

// "test" followed by lowercase letters and digits. Starting with "test" means no prefix can name an
// app schema (public, auth, storage, ...); having no underscore means one prefix's schemas never
// look like another prefix's numbered ones, so dropping stale "<prefix>_N" schemas stays in its lane.
const PREFIX = /^test[a-z0-9]*$/

export function testSchemaPrefix(env: Env = process.env): string {
  const prefix = env.TEST_SCHEMA_PREFIX || 'test'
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

export function e2eServers(env: Env = process.env) {
  const webPort = port(env, 'E2E_WEB_PORT', 3100)
  const apiPort = port(env, 'E2E_API_PORT', 3101)
  return { webPort, apiPort, web: `http://localhost:${webPort}`, api: `http://localhost:${apiPort}` }
}

function port(env: Env, name: string, fallback: number): number {
  const value = env[name]
  if (!value) return fallback
  const n = Number(value)
  if (!/^[0-9]+$/.test(value) || n < 1 || n > 65535) throw new Error(`${name} must be a port number, not "${value}"`)
  return n
}
