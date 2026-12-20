import { describe, expect, it } from 'vitest'
import { e2eServers, isTestSchema, serverTestSchemas, testSchemaPrefix } from '../../scripts/test-isolation.js'

describe('the test schema prefix', () => {
  it('is "test" by default', () => {
    expect(testSchemaPrefix({})).toBe('test')
    expect(testSchemaPrefix({ TEST_SCHEMA_PREFIX: '' })).toBe('test')
  })

  it('comes from TEST_SCHEMA_PREFIX', () => {
    expect(testSchemaPrefix({ TEST_SCHEMA_PREFIX: 'testalice' })).toBe('testalice')
    expect(testSchemaPrefix({ TEST_SCHEMA_PREFIX: 'test2' })).toBe('test2')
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

describe('the browser test servers', () => {
  it('use ports 3100 and 3101 by default', () => {
    expect(e2eServers({})).toEqual({
      webPort: 3100,
      apiPort: 3101,
      web: 'http://localhost:3100',
      api: 'http://localhost:3101',
    })
  })

  it('take their ports from E2E_WEB_PORT and E2E_API_PORT', () => {
    expect(e2eServers({ E2E_WEB_PORT: '4200', E2E_API_PORT: '4201' })).toEqual({
      webPort: 4200,
      apiPort: 4201,
      web: 'http://localhost:4200',
      api: 'http://localhost:4201',
    })
  })

  it.each(['abc', '0', '70000', '31.5'])('refuse port %j', (port) => {
    expect(() => e2eServers({ E2E_WEB_PORT: port })).toThrow(/E2E_WEB_PORT/)
    expect(() => e2eServers({ E2E_API_PORT: port })).toThrow(/E2E_API_PORT/)
  })
})
