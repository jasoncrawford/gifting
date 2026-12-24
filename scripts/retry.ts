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
    const stop = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal)
      } catch {
        // Already gone.
      }
    }
    let kill: NodeJS.Timeout | undefined
    const timer = setTimeout(() => {
      console.log(`\n${seconds}s is up: stopping it.`)
      stop('SIGTERM')
      kill = setTimeout(() => stop('SIGKILL'), 10_000)
    }, seconds * 1000)
    const done = (ok: boolean) => {
      clearTimeout(timer)
      clearTimeout(kill)
      resolve(ok)
    }
    child.on('error', () => done(false))
    child.on('exit', (code) => done(code === 0))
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
