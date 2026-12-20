import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { e2eServers, isOwnTestSchema, isTestSchema, serverTestSchemas, testSchemaPrefix } from '../../scripts/test-isolation.js'

const CI = { CI: 'true' }

describe('the test schema prefix', () => {
  it('is "test" in CI', () => {
    expect(testSchemaPrefix(CI)).toBe('test')
    expect(testSchemaPrefix({ ...CI, TEST_SCHEMA_PREFIX: '' })).toBe('test')
  })

  // Outside CI, each checkout gets its own, so parallel runs from different checkouts never share schemas.
  it("is derived from the checkout's path outside CI", () => {
    const a = testSchemaPrefix({}, '/work/alice/gifting')
    expect(a).toMatch(/^test[0-9a-f]{6}$/)
    expect(testSchemaPrefix({ TEST_SCHEMA_PREFIX: '' }, '/work/alice/gifting')).toBe(a)
    expect(testSchemaPrefix({ CI: '' }, '/work/alice/gifting')).toBe(a)
    expect(testSchemaPrefix({}, '/work/bob/gifting')).not.toBe(a)
  })

  it("defaults to this checkout's own prefix", () => {
    expect(testSchemaPrefix({})).toBe(testSchemaPrefix({}, path.resolve(import.meta.dirname, '../..')))
  })

  it('comes from TEST_SCHEMA_PREFIX, in CI or not', () => {
    expect(testSchemaPrefix({ TEST_SCHEMA_PREFIX: 'testalice' })).toBe('testalice')
    expect(testSchemaPrefix({ ...CI, TEST_SCHEMA_PREFIX: 'test2' })).toBe('test2')
  })

  // Must start with "test" (so no prefix can name an app schema like public), and have no
  // underscore (so one prefix's schemas never look like another prefix's numbered schemas).
  it.each(['public', 'auth', 'test_2', 'Test', 'test-a', 'test a', 'te'])('refuses %j', (prefix) => {
    expect(() => testSchemaPrefix({ TEST_SCHEMA_PREFIX: prefix })).toThrow(/TEST_SCHEMA_PREFIX/)
  })

  it('names one server test schema per worker', () => {
    expect(serverTestSchemas('test', 2)).toEqual(['test_1', 'test_2'])
    expect(serverTestSchemas('testbob', 3)).toEqual(['testbob_1', 'testbob_2', 'testbob_3'])
  })
})

describe('isTestSchema', () => {
  it.each(['test', 'test_1', 'testbob', 'testbob_12'])('accepts %j', (name) => {
    expect(isTestSchema(name)).toBe(true)
  })

  it.each(['public', 'storage', 'test_', 'test_1_2', 'test-1', 'Test'])('refuses %j', (name) => {
    expect(isTestSchema(name)).toBe(false)
  })
})

describe('isOwnTestSchema', () => {
  it.each(['testbob', 'testbob_1', 'testbob_12'])('counts %j as testbob\'s', (name) => {
    expect(isOwnTestSchema(name, 'testbob')).toBe(true)
  })

  it.each(['test', 'test_1', 'testbobby', 'testbobby_1', 'testbob_', 'public'])('does not count %j as testbob\'s', (name) => {
    expect(isOwnTestSchema(name, 'testbob')).toBe(false)
  })
})

describe('the browser test servers', () => {
  it('use ports 3100 and 3101 in CI', () => {
    expect(e2eServers(CI)).toEqual({
      webPort: 3100,
      apiPort: 3101,
      web: 'http://localhost:3100',
      api: 'http://localhost:3101',
    })
  })

  it("use a pair of ports derived from the checkout's path outside CI", () => {
    const a = e2eServers({}, '/work/alice/gifting')
    expect(a.webPort % 2).toBe(0)
    expect(a.webPort).toBeGreaterThanOrEqual(4100)
    expect(a.apiPort).toBe(a.webPort + 1)
    expect(a.apiPort).toBeLessThanOrEqual(4999)
    expect(a.web).toBe(`http://localhost:${a.webPort}`)
    expect(a.api).toBe(`http://localhost:${a.apiPort}`)
    expect(e2eServers({}, '/work/alice/gifting')).toEqual(a)
    expect(e2eServers({}, '/work/bob/gifting').webPort).not.toBe(a.webPort)
  })

  it('take their ports from E2E_WEB_PORT and E2E_API_PORT', () => {
    expect(e2eServers({ E2E_WEB_PORT: '4200', E2E_API_PORT: '4201' })).toEqual({
      webPort: 4200,
      apiPort: 4201,
      web: 'http://localhost:4200',
      api: 'http://localhost:4201',
    })
    expect(e2eServers({ ...CI, E2E_WEB_PORT: '4200', E2E_API_PORT: '4201' }).webPort).toBe(4200)
  })

  it.each(['abc', '0', '70000', '31.5'])('refuse port %j', (port) => {
    expect(() => e2eServers({ E2E_WEB_PORT: port })).toThrow(/E2E_WEB_PORT/)
    expect(() => e2eServers({ E2E_API_PORT: port })).toThrow(/E2E_API_PORT/)
  })
})
