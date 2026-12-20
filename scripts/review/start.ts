import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { serve } from '@hono/node-server'
import { sql } from '../../server/db.js'
import { runOutbox } from '../../server/jobs/outbox.js'
import { resetDemo } from '../../server/review/demo.js'
import { reviewProblems } from '../../server/review/guard.js'
import { createHub } from '../../server/review/hub.js'

const HUB_PORT = 3002
const OUTBOX_EVERY_MS = 10_000

function stop(message: string): never {
  console.error(`\n${message}\n`)
  process.exit(1)
}

function run(command: string, args: string[], failure: string): void {
  if (spawnSync(command, args, { stdio: 'inherit' }).status !== 0) stop(failure)
}

async function ready(url: string): Promise<void> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    try {
      await fetch(url)
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }
  stop(`${url} didn't start within a minute. See the output above.`)
}

const problems = reviewProblems(process.env)
if (problems.length > 0) stop(`Not starting the review setup:\n- ${problems.join('\n- ')}`)
if (Number(process.versions.node.split('.')[0]) < 22) stop(`This needs Node 22, and this is ${process.version}. Run: nvm use`)
if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) stop('Docker is not running. Open Docker, then run this again.')

run('supabase', ['start'], 'Supabase did not start. See the output above.')
run('supabase', ['migration', 'up', '--local'], 'The database migrations did not apply. See the output above.')

const [{ count }] = await sql`select count(*)::int as count from people`
if (count === 0) await resetDemo()

const children: ChildProcess[] = [
  spawn('npx', ['vite'], { stdio: 'inherit' }),
  spawn('npx', ['tsx', 'watch', '--env-file=.env', 'server/dev.ts'], { stdio: 'inherit' }),
]
let ending = false
function end(code: number): void {
  if (ending) return
  ending = true
  for (const child of children) child.kill()
  process.exit(code)
}
process.on('SIGINT', () => end(0))
process.on('SIGTERM', () => end(0))
// A server that stops (a port already taken, say) leaves the app half working, so everything stops.
for (const child of children) child.on('exit', () => end(1))

await ready('http://localhost:3000')
await ready('http://localhost:3001/api/health')

// Stands in for the five-minute schedule, a bit faster, so a retried send doesn't keep anyone waiting.
setInterval(() => void runOutbox(new Date()).catch((err) => console.error('outbox:', err)), OUTBOX_EVERY_MS)

serve({ fetch: createHub({ kind: 'local', port: HUB_PORT }).fetch, port: HUB_PORT, hostname: '127.0.0.1' })
console.log(`\nReady. Open http://localhost:${HUB_PORT}\nPress Ctrl+C to stop.\n`)
