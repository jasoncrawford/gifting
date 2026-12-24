// Runs a command, giving each attempt a time limit and trying again if it fails or runs out of time.
// CI uses it for downloads that are usually quick but now and then crawl, so a slow mirror fails in minutes
// with a clear message rather than eating the time the tests need.
//
//   tsx scripts/retry.ts --attempts 3 --seconds 90 --what "Playwright's system packages" -- <command> [args...]
import { spawn } from 'node:child_process'

function parse(argv: string[]) {
  const split = argv.indexOf('--')
  if (split < 0 || split === argv.length - 1) throw new Error('usage: retry.ts [--attempts N] [--seconds N] [--what TEXT] -- command [args...]')
  const opts = new Map<string, string>()
  for (let i = 0; i < split; i += 2) opts.set(argv[i], argv[i + 1])
  return {
    attempts: Number(opts.get('--attempts') ?? 3),
    seconds: Number(opts.get('--seconds') ?? 60),
    what: opts.get('--what') ?? argv[split + 1],
    command: argv.slice(split + 1),
  }
}

// Resolves true if the command exits 0 in time. Out of time, it stops the command and everything it started.
function attempt(command: string[], seconds: number): Promise<boolean> {
  return new Promise((resolve) => {
    // Its own process group, so a timeout reaches the children too (npx, sudo, apt-get).
    const child = spawn(command[0], command.slice(1), { stdio: 'inherit', detached: true })
    // Returns false once no process in the group is left.
    const signal = (sig: NodeJS.Signals | 0) => {
      try {
        process.kill(-child.pid!, sig)
        return true
      } catch {
        return false
      }
    }
    let timedOut = false
    const timer = setTimeout(async () => {
      timedOut = true
      console.log(`\n${seconds}s is up: stopping it.`)
      signal('SIGTERM')
      // Wait for every process it started to exit, not just the command itself, so the next attempt
      // can't collide with a leftover (apt-get holding its lock, say). Force it after 10 seconds.
      const deadline = Date.now() + 10_000
      while (signal(0)) {
        if (Date.now() > deadline) signal('SIGKILL')
        await new Promise((r) => setTimeout(r, 100))
      }
      resolve(false)
    }, seconds * 1000)
    child.on('error', () => {
      clearTimeout(timer)
      resolve(false)
    })
    child.on('exit', (code) => {
      if (timedOut) return
      clearTimeout(timer)
      resolve(code === 0)
    })
  })
}

const { attempts, seconds, what, command } = parse(process.argv.slice(2))
for (let n = 1; n <= attempts; n++) {
  if (await attempt(command, seconds)) process.exit(0)
  if (n < attempts) console.log(`Attempt ${n} of ${attempts} at ${what} failed or took over ${seconds}s. Trying again.`)
}
console.log(
  `::error::Gave up on ${what} after ${attempts} attempts of up to ${seconds}s each. ` +
    'This is usually a slow download mirror, not the code: rerun the job.',
)
process.exit(1)
