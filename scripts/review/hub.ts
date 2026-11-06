import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { linkFor } from '../../server/auth/links.js'
import { sql } from '../../server/db.js'
import { processInbound } from '../../server/email/inbound.js'
import { readTestMail } from '../../server/email/mailer.js'
import { runDigests } from '../../server/jobs/digests.js'
import { runOutbox } from '../../server/jobs/outbox.js'
import { runReminders } from '../../server/jobs/reminders.js'
import { GUIDE, resetDemo } from './demo.js'

const DAY_MS = 24 * 60 * 60 * 1000

// Everything a person needs to try the app by hand: sign in as anyone, and read the mail they'd get.
// It runs beside the app, on this machine only, and is no part of what gets deployed.
export function createHub(port: number): Hono {
  const hub = new Hono()
  const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`])

  // It hands out sign-in links and can wipe data, so another site in the browser mustn't reach it.
  hub.use('*', async (c, next) => {
    const origin = c.req.header('origin')
    const fromHere = !origin || allowedHosts.has(origin.replace(/^https?:\/\//, ''))
    if (!allowedHosts.has(c.req.header('host') ?? '') || !fromHere) return c.text('Not allowed', 403)
    await next()
  })

  hub.get('/', (c) => c.html(PAGE))

  hub.get('/state', async (c) => {
    const people = await sql`select id, name, email from public.people where email is not null order by created_at, name`
    const mail = await readTestMail()
    return c.json({
      people: people.map((p) => ({ id: p.id, name: p.name, email: p.email, note: GUIDE[p.name] ?? '' })),
      mail: mail.reverse().map((m) => ({ id: m.id, to: m.to, subject: m.subject, html: m.html, canReply: !!m.replyTo, sentAt: m.sentAt })),
    })
  })

  hub.get('/sign-in/:id', async (c) => {
    const [person] = await sql`select id, email from public.people where id = ${c.req.param('id')}`
    if (!person?.email) return c.text('No such person', 404)
    return c.redirect(await linkFor({ id: person.id, email: person.email }, '/', new Date()))
  })

  hub.post('/actions/reset', async (c) => {
    await resetDemo()
    return c.json({ message: 'Demo data and mail are back to the start. Sign in again.' })
  })

  // The real job, a day ahead: a digest covers up to 9am Eastern, so today's activity is otherwise tomorrow's.
  hub.post('/actions/digest', async (c) => {
    const [{ count }] = await sql`select count(*)::int as count from public.email_outbox where kind = 'digest'`
    const { queued } = await runDigests(new Date(Date.now() + (count + 1) * DAY_MS))
    await runOutbox(new Date())
    // The window ended in the future; put each person back, so what happens next is in the next digest.
    await sql`update public.event_members set last_digest_at = now() where last_digest_at > now()`
    return c.json({ message: queued ? `Sent ${queued} digest${queued === 1 ? '' : 's'}.` : 'No digests: nothing new has happened yet. Comment on or add an idea first.' })
  })

  hub.post('/actions/reminders', async (c) => {
    const { queued } = await runReminders(new Date())
    await runOutbox(new Date())
    return c.json({ message: queued ? `Sent ${queued} reminder${queued === 1 ? '' : 's'}.` : 'No reminders due. Each occasion sends its reminder once.' })
  })

  // The real inbound code on a reply as Resend would hand it over, signed off by a sender check that passed.
  hub.post('/actions/reply', async (c) => {
    const { mailId, text } = await c.req.json<{ mailId: string; text: string }>()
    const mail = (await readTestMail()).find((m) => m.id === mailId)
    if (!mail?.replyTo) return c.json({ message: "This email can't be replied to." }, 400)
    const at = new Date()
    const emailId = randomUUID()
    const outcome = await processInbound(
      {
        type: 'email.received',
        created_at: at.toISOString(),
        data: {
          email_id: emailId,
          created_at: at.toISOString(),
          from: mail.to,
          to: [mail.replyTo],
          cc: [],
          bcc: [],
          received_for: [mail.replyTo],
          message_id: `<${emailId}@review.example.test>`,
          subject: `Re: ${mail.subject}`,
          attachments: [],
        },
      },
      {
        now: at,
        fetchEmail: async () => ({
          from: mail.to,
          to: [mail.replyTo!],
          cc: [],
          text,
          html: null,
          headers: {},
          authentication: { dmarc: 'pass', dkim: 'pass', spf: 'pass' },
        }),
        fetchAttachments: async () => [],
      },
    )
    return c.json({ message: outcome === 'posted' ? 'Posted to the thread.' : `Not posted (${outcome}).` })
  })

  return hub
}

const PAGE = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Under Wraps review</title>
<style>
  :root { --ink: #17302B; --soft: #48605A; --pine: #0F5C4D; --line: #D5E0DC; --wash: #F3F7F5; --rose: #B81F4D; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--wash); color: var(--ink); font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 1160px; margin: 0 auto; padding: 32px 16px 64px; }
  h1 { margin: 0; font-size: 32px; }
  h2 { margin: 0 0 12px; font-size: 22px; }
  p { margin: 4px 0 0; }
  .soft { color: var(--soft); }
  .columns { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 7fr); gap: 32px; margin-top: 24px; align-items: start; }
  @media (max-width: 860px) { .columns { grid-template-columns: minmax(0, 1fr); } }
  section + section { margin-top: 32px; }
  .person { display: flex; gap: 12px; align-items: center; justify-content: space-between; padding: 12px 0; border-top: 1px solid var(--line); }
  a.go, button { flex: none; min-height: 44px; padding: 0 16px; border: 0; border-radius: 22px; background: var(--pine); color: #fff; font: 600 15px system-ui, sans-serif; cursor: pointer; display: inline-flex; align-items: center; text-decoration: none; white-space: nowrap; }
  button.quiet { background: transparent; color: var(--ink); border: 1.5px solid var(--soft); }
  a:focus-visible, button:focus-visible, select:focus-visible, textarea:focus-visible, summary:focus-visible { outline: 3px solid var(--rose); outline-offset: 2px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  #said { min-height: 24px; margin-top: 12px; font-weight: 600; }
  ol { margin: 0; padding-left: 20px; }
  li + li { margin-top: 6px; }
  .bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
  .bar h2 { margin: 0; }
  select, textarea { font: inherit; color: inherit; border: 1.5px solid var(--soft); border-radius: 10px; background: #fff; padding: 8px 10px; }
  select { min-height: 44px; }
  textarea { width: 100%; }
  details { background: #fff; border-radius: 12px; margin-bottom: 8px; }
  summary { padding: 12px 16px; cursor: pointer; }
  summary strong { overflow-wrap: anywhere; }
  summary span { display: block; }
  .open { padding: 0 16px 16px; }
  iframe { width: 100%; height: 480px; border: 1px solid var(--line); border-radius: 8px; background: #fff; }
  .reply { margin-top: 12px; display: flex; flex-direction: column; gap: 8px; align-items: flex-start; }
</style>
</head>
<body>
<main>
  <h1>Under Wraps review</h1>
  <p class="soft">Sign in as anyone and read the mail they'd get. Only on this machine, and no real mail goes out.</p>
  <div class="columns">
    <div>
      <section>
        <h2>Sign in as</h2>
        <div id="people"></div>
        <p class="soft">Each browser window holds one person. To see two at once, open the second in a private window.</p>
      </section>
      <section>
        <h2>Things to try</h2>
        <ol>
          <li>As Sam, open Christmas, then Priya's boots idea and the scarf.</li>
          <li>As Priya, open the same event and boots idea, and see what's hidden.</li>
          <li>With two windows open, comment as one person and watch the other update.</li>
          <li>As Priya, press "I changed my mind" on an idea, then look as Sam.</li>
          <li>Comment on an idea, then read the mail here and reply to it.</li>
          <li>As Jo, create a first event and invite someone. The invitation arrives here.</li>
          <li>Open past events, and see that last Christmas can't be changed.</li>
          <li>Narrow the window to phone width.</li>
        </ol>
      </section>
      <section>
        <h2>Run by hand</h2>
        <p class="soft">In production these run on a schedule.</p>
        <div class="actions" style="margin-top:12px">
          <button data-action="digest">Send digests</button>
          <button data-action="reminders">Send reminders</button>
          <button class="quiet" data-action="reset">Reset demo data</button>
        </div>
        <p id="said" role="status"></p>
      </section>
    </div>
    <section>
      <div class="bar">
        <h2>Mail</h2>
        <label>For <select id="who"><option value="">everyone</option></select></label>
      </div>
      <div id="mail"></div>
    </section>
  </div>
</main>
<script>
  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n }
  const said = document.getElementById('said')
  let shown = ''

  async function post(path, body) {
    said.textContent = 'Working...'
    try {
      const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })
      said.textContent = (await res.json()).message
    } catch { said.textContent = "That didn't work. Check that npm run review is still running." }
    await load()
  }

  function renderPeople(people) {
    document.getElementById('people').replaceChildren(...people.map((p) =>
      el('div', { className: 'person' },
        el('div', {}, el('strong', { textContent: p.name }), el('p', { className: 'soft', textContent: p.note })),
        el('a', { className: 'go', href: '/sign-in/' + p.id, target: '_blank', textContent: 'Sign in', ariaLabel: 'Sign in as ' + p.name }))))
    const who = document.getElementById('who')
    const chosen = who.value
    who.replaceChildren(el('option', { value: '', textContent: 'everyone' }), ...people.map((p) => el('option', { value: p.email, textContent: p.name })))
    who.value = chosen
  }

  function renderMail(mail) {
    const who = document.getElementById('who').value
    const list = mail.filter((m) => !who || m.to === who)
    const box = document.getElementById('mail')
    if (list.length === 0) { box.replaceChildren(el('p', { className: 'soft', textContent: 'No mail yet. Comment on an idea or invite someone.' })); return }
    const open = new Set([...box.querySelectorAll('details[open]')].map((d) => d.dataset.id))
    box.replaceChildren(...list.map((m) => {
      const frame = el('iframe', { title: m.subject })
      frame.setAttribute('sandbox', 'allow-popups allow-top-navigation-by-user-activation')
      frame.srcdoc = '<base target="_top">' + m.html
      const inner = el('div', { className: 'open' }, frame)
      if (m.canReply) {
        const text = el('textarea', { rows: 3, ariaLabel: 'Reply to ' + m.subject, placeholder: 'Write a reply, as ' + m.to })
        inner.append(el('div', { className: 'reply' }, text, el('button', { textContent: 'Send reply', onclick: () => post('/actions/reply', { mailId: m.id, text: text.value }) })))
      }
      const row = el('details', {}, el('summary', {}, el('strong', { textContent: m.subject }), el('span', { className: 'soft', textContent: 'To ' + m.to + ', ' + new Date(m.sentAt).toLocaleTimeString() })), inner)
      row.dataset.id = m.id
      row.open = open.has(m.id)
      return row
    }))
  }

  async function load() {
    const state = await (await fetch('/state')).json()
    const who = document.getElementById('who').value
    const key = JSON.stringify([state.people.map((p) => p.id), state.mail.map((m) => m.id), who])
    if (key === shown) return
    shown = key
    renderPeople(state.people)
    renderMail(state.mail)
  }

  document.querySelectorAll('[data-action]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.action === 'reset' && !confirm('Put the demo data back to the start? Everything you did will go.')) return
    post('/actions/' + b.dataset.action)
  }))
  document.getElementById('who').addEventListener('change', load)
  load()
  setInterval(load, 3000)
</script>
</body>
</html>`
