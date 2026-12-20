import { Hono } from 'hono'
import { HttpError, notFound } from './http.js'
import { accountRoutes } from './routes/account.js'
import { authRoutes } from './routes/auth.js'
import { commentRoutes } from './routes/comments.js'
import { eventRoutes } from './routes/events.js'
import { ideaRoutes } from './routes/ideas.js'
import { jobRoutes } from './routes/jobs.js'
import { peopleRoutes } from './routes/people.js'
import { timingRoutes } from './routes/timing.js'
import { unsubscribeRoutes } from './routes/unsubscribe.js'
import { webhookRoutes } from './routes/webhooks.js'
import { requestTiming } from './timing.js'

export const app = new Hono().basePath('/api')

app.use(requestTiming)

app.get('/health', (c) => c.json({ ok: true }))
app.route('/auth', authRoutes)
app.route('/account', accountRoutes)
app.route('/events', eventRoutes)
app.route('/jobs', jobRoutes)
app.route('/timing', timingRoutes)
app.route('/unsubscribe', unsubscribeRoutes)
app.route('/webhooks', webhookRoutes)
app.route('/', peopleRoutes)
app.route('/', ideaRoutes)
app.route('/', commentRoutes)

app.notFound((c) => notFound(c))
app.onError((err, c) => {
  if (err instanceof HttpError) return c.json(err.body, err.status)
  console.error(err)
  return c.json({ error: 'Something went wrong.' }, 500)
})
