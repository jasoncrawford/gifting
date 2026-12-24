import { execFile } from 'node:child_process'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const script = new URL('../../scripts/retry.ts', import.meta.url).pathname
// tsx itself, not through npx, which can take seconds just to start.
const tsx = new URL('../../node_modules/.bin/tsx', import.meta.url).pathname

// Runs scripts/retry.ts the way CI does, and never throws: it hands back the exit code and output instead.
async function retry(args: string[]) {
  try {
    const { stdout, stderr } = await promisify(execFile)(tsx, [script, ...args])
    return { code: 0, out: stdout + stderr }
  } catch (e) {
    const err = e as { code: number; stdout: string; stderr: string }
    return { code: err.code, out: err.stdout + err.stderr }
  }
}

// Each run starts tsx and some wait out a time limit, so they take a few seconds.
describe('scripts/retry.ts', { timeout: 20_000 }, () => {
  it('runs the command once when it works', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'retry-'))
    const log = join(dir, 'log')
    const { code } = await retry(['--attempts', '3', '--seconds', '10', '--', 'sh', '-c', `echo ran >> ${log}`])
    expect(code).toBe(0)
    expect(await readFile(log, 'utf8')).toBe('ran\n')
  })

  it('tries again after a failure, and succeeds if a later attempt does', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'retry-'))
    const log = join(dir, 'log')
    // Fails the first time, works the second.
    const cmd = `echo ran >> ${log}; [ $(wc -l < ${log}) -ge 2 ]`
    const { code } = await retry(['--attempts', '3', '--seconds', '10', '--', 'sh', '-c', cmd])
    expect(code).toBe(0)
    expect(await readFile(log, 'utf8')).toBe('ran\nran\n')
  })

  it('stops an attempt that runs too long, tries again, and gives up with a clear error', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'retry-'))
    const log = join(dir, 'log')
    const started = Date.now()
    const { code, out } = await retry([
      '--attempts', '2', '--seconds', '1', '--what', 'the slow thing', '--',
      'sh', '-c', `echo ran >> ${log}; sleep 30`,
    ])
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(code).not.toBe(0)
    expect(await readFile(log, 'utf8')).toBe('ran\nran\n')
    expect(out).toMatch(/::error::.*the slow thing.*2 attempts/)
  })

  it("waits for everything a stopped attempt started to exit before trying again, so they can't collide", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'retry-'))
    const log = join(dir, 'log')
    // The command itself dies at once, but a process it started takes a second to wind down (as apt-get might).
    const cmd = `(trap "sleep 1; echo stopped >> ${log}; exit" TERM; while :; do sleep 0.1; done) & echo start >> ${log}; wait`
    const { code } = await retry(['--attempts', '2', '--seconds', '1', '--', 'sh', '-c', cmd])
    expect(code).not.toBe(0)
    expect(await readFile(log, 'utf8')).toBe('start\nstopped\nstart\nstopped\n')
  })

  it('gives up after the last failed attempt', async () => {
    const { code, out } = await retry(['--attempts', '2', '--seconds', '10', '--what', 'x', '--', 'false'])
    expect(code).not.toBe(0)
    expect(out).toMatch(/::error::/)
  })
})
