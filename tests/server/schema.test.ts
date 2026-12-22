import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import postgres from 'postgres'
import ws from 'ws'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { env } from '../../server/env.js'
import { sql } from '../../server/db.js'
import { christmasFixture } from './helpers/fixtures.js'

// The same WebSocket transport the server passes to Realtime.
const makeClient = (key: string) =>
  createClient(env.SUPABASE_URL, key, { auth: { persistSession: false }, realtime: { transport: ws as never } })

const COLUMNS: Record<string, string[]> = {
  people: ['id', 'auth_user_id', 'name', 'short_name', 'email', 'photo_path', 'email_status', 'all_email_off',
    'photo_prompted_at', 'event_photo_prompted_at', 'photo_chosen_at', 'password_hash', 'deleted_at', 'created_at', 'updated_at'],
  events: ['id', 'creator_id', 'title', 'kind', 'image', 'recurrence', 'deleted_at', 'created_at', 'updated_at'],
  event_members: ['id', 'event_id', 'person_id', 'gets_gifts', 'participates', 'digest_on',
    'last_digest_at', 'removed_at', 'created_at', 'updated_at'],
  occurrences: ['id', 'event_id', 'date', 'reminded_at', 'created_at', 'updated_at'],
  ideas: ['id', 'occurrence_id', 'recipient_id', 'suggested_by', 'title', 'email_subject', 'group_position',
    'recipient_position', 'decision', 'decided_by', 'decided_at', 'decision_page', 'decision_seq', 'withdrawn_at', 'created_at', 'updated_at'],
  idea_givers: ['idea_id', 'person_id', 'created_at'],
  comments: ['id', 'idea_id', 'author_id', 'body', 'source', 'email_message_id', 'client_token', 'edited_at', 'deleted_at',
    'created_at', 'updated_at'],
  comment_images: ['id', 'comment_id', 'storage_path', 'content_type', 'created_at'],
  comment_tags: ['comment_id', 'person_id', 'created_at'],
  idea_subscriptions: ['idea_id', 'person_id', 'state', 'created_at', 'updated_at'],
  login_tokens: ['id', 'person_id', 'token_hash', 'purpose', 'next', 'new_email', 'sent_to', 'requested_from', 'expires_at', 'used_at', 'created_at', 'updated_at'],
  reply_tokens: ['id', 'person_id', 'idea_id', 'event_id', 'kind', 'token', 'revoked_at', 'created_at', 'updated_at'],
  email_outbox: ['id', 'person_id', 'kind', 'dedupe_key', 'payload', 'sent_at', 'dropped_at', 'claimed_at', 'next_attempt_at', 'attempts', 'created_at', 'updated_at'],
  rate_limits: ['key', 'window_start', 'count'],
  activity_log: ['id', 'event_id', 'idea_id', 'actor_id', 'kind', 'details', 'created_at'],
  review_mail: ['id', 'message', 'sent_at'],
}
const TABLES = Object.keys(COLUMNS)

describe('tables and columns', () => {
  it.each(TABLES)('%s has exactly the listed columns', async (table) => {
    const rows = await sql`
      select column_name from information_schema.columns
      where table_schema = current_schema() and table_name = ${table}`
    expect(rows.map((r) => r.column_name).sort()).toEqual([...COLUMNS[table]].sort())
  })

  it('ideas can be withdrawn but not soft-deleted', async () => {
    const rows = await sql`
      select column_name from information_schema.columns
      where table_schema = current_schema() and table_name = 'ideas'`
    const names = rows.map((r) => r.column_name)
    expect(names).toContain('withdrawn_at')
    expect(names).not.toContain('deleted_at')
  })
})

describe('constraints', () => {
  it('rejects an unknown event kind', async () => {
    const [p] = await sql`insert into people (name) values ('K') returning id`
    await expect(
      sql`insert into events (creator_id, title, kind) values (${p.id}, 't', 'party')`,
    ).rejects.toThrow(/check constraint/)
  })

  it('people.email is unique ignoring case', async () => {
    const email = `ruth-${randomUUID().slice(0, 8)}@x.com`
    await sql`insert into people (name, email) values ('Ruth', ${email})`
    await expect(sql`insert into people (name, email) values ('Ruth 2', ${email.toUpperCase()})`).rejects.toThrow(
      /people_email_lower_key/,
    )
  })

  it('people.auth_user_id is unique when present, and many people may have none', async () => {
    const auth = randomUUID()
    await sql`insert into people (name, auth_user_id) values ('A', ${auth})`
    await expect(sql`insert into people (name, auth_user_id) values ('B', ${auth})`).rejects.toThrow(/duplicate key/)
    await sql`insert into people (name) values ('C')`
    await sql`insert into people (name) values ('D')`
  })

  it('rejects an event member with both toggles off', async () => {
    const f = await christmasFixture()
    const [p] = await sql`insert into people (name) values ('Nobody') returning id`
    await expect(
      sql`insert into event_members (event_id, person_id, gets_gifts, participates)
          values (${f.eventId}, ${p.id}, false, false)`,
    ).rejects.toThrow(/event_members_one_toggle/)
  })

  it('rejects a second membership of the same person in an event', async () => {
    const f = await christmasFixture()
    await expect(
      sql`insert into event_members (event_id, person_id, participates)
          values (${f.eventId}, ${f.people.alex.id}, true)`,
    ).rejects.toThrow(/duplicate key/)
  })

  it('defaults a new idea to considering', async () => {
    const f = await christmasFixture()
    const [row] = await sql`
      insert into ideas (occurrence_id, recipient_id, suggested_by, title, email_subject)
      values (${f.occurrenceId}, ${f.people.sam.id}, ${f.people.alex.id}, 't', 's') returning decision`
    expect(row.decision).toBe('considering')
  })

  it('rejects bad enum values', async () => {
    const f = await christmasFixture()
    await expect(
      sql`insert into ideas (occurrence_id, recipient_id, suggested_by, title, email_subject, decision)
          values (${f.occurrenceId}, ${f.people.sam.id}, ${f.people.alex.id}, 't', 's', 'maybe')`,
    ).rejects.toThrow(/check constraint/)
    await expect(sql`insert into people (name, email_status) values ('X', 'weird')`).rejects.toThrow(
      /check constraint/,
    )
  })

  it.each([
    ['reply_tokens.token', 'reply_tokens', 'token'],
    ['login_tokens.token_hash', 'login_tokens', 'token_hash'],
  ])('%s is unique', async (_n, table, column) => {
    const f = await christmasFixture()
    const value = randomUUID()
    const insert = () =>
      table === 'reply_tokens'
        ? sql`insert into reply_tokens (person_id, token) values (${f.people.alex.id}, ${value})`
        : sql`insert into login_tokens (person_id, token_hash, purpose, expires_at)
              values (${f.people.alex.id}, ${value}, 'email_link', now())`
    await insert()
    await expect(insert()).rejects.toThrow(new RegExp(`${table}_${column}_key`))
  })

  it('comments.email_message_id is unique per author when present', async () => {
    const f = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const insert = (author: string, mid: string | null) =>
      sql`insert into comments (idea_id, author_id, body, source, email_message_id)
          values (${idea.id}, ${author}, 'x', 'email', ${mid})`
    const mid = `<${randomUUID()}@mail.example>`
    await insert(f.people.alex.id, mid)
    await expect(insert(f.people.alex.id, mid)).rejects.toThrow(/email_message_id_key/)
    await insert(f.people.ruth.id, mid)
    await insert(f.people.alex.id, null)
    await insert(f.people.alex.id, null)
  })

  it('email_outbox.dedupe_key is unique', async () => {
    const f = await christmasFixture()
    const key = `digest:${randomUUID()}`
    const insert = () =>
      sql`insert into email_outbox (person_id, kind, dedupe_key) values (${f.people.alex.id}, 'digest', ${key})
          on conflict do nothing returning id`
    expect(await insert()).toHaveLength(1)
    expect(await insert()).toHaveLength(0)
    await expect(
      sql`insert into email_outbox (person_id, kind, dedupe_key) values (${f.people.alex.id}, 'digest', ${key})`,
    ).rejects.toThrow(/dedupe_key_key/)
  })
})

describe('deleting an idea', () => {
  it('cascades to comments, images, tags, subscriptions, givers and activity, and clears reply tokens', async () => {
    const f = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const alex = f.people.alex.id
    const [image] = await sql`
      insert into comment_images (comment_id, storage_path, content_type)
      values (${idea.commentIds[0]}, 'a/b.png', 'image/png') returning id`
    await sql`insert into comment_tags (comment_id, person_id) values (${idea.commentIds[0]}, ${f.people.sam.id})`
    await sql`insert into activity_log (event_id, idea_id, actor_id, kind)
              values (${f.eventId}, ${idea.id}, ${alex}, 'idea_added')`
    const [ideaToken] = await sql`
      insert into reply_tokens (person_id, idea_id, token) values (${alex}, ${idea.id}, ${randomUUID()}) returning id`
    const [digestToken] = await sql`
      insert into reply_tokens (person_id, kind, token) values (${alex}, 'digest', ${randomUUID()}) returning id`
    const [outbox] = await sql`
      insert into email_outbox (person_id, kind, dedupe_key, payload)
      values (${alex}, 'deleted_gift', ${randomUUID()}, ${sql.json({ ideaId: idea.id })}) returning id`

    const count = async (table: string, col: string, id: string) =>
      (await sql`select count(*)::int as n from ${sql(table)} where ${sql(col)} = ${id}`)[0].n
    expect(await count('comments', 'idea_id', idea.id)).toBe(2)
    expect(await count('idea_givers', 'idea_id', idea.id)).toBe(1)
    expect(await count('idea_subscriptions', 'idea_id', idea.id)).toBe(2)

    await sql`delete from ideas where id = ${idea.id}`

    expect(await count('comments', 'idea_id', idea.id)).toBe(0)
    expect(await count('comment_images', 'id', image.id)).toBe(0)
    expect(await count('comment_tags', 'comment_id', idea.commentIds[0])).toBe(0)
    expect(await count('idea_subscriptions', 'idea_id', idea.id)).toBe(0)
    expect(await count('idea_givers', 'idea_id', idea.id)).toBe(0)
    expect(await count('activity_log', 'idea_id', idea.id)).toBe(0)
    const [reply] = await sql`select idea_id, kind from reply_tokens where id = ${ideaToken.id}`
    expect(reply).toEqual({ idea_id: null, kind: 'idea' })
    const [digest] = await sql`select idea_id, kind from reply_tokens where id = ${digestToken.id}`
    expect(digest).toEqual({ idea_id: null, kind: 'digest' })
    expect(await count('email_outbox', 'id', outbox.id)).toBe(1)
  })
})

describe('row level security', () => {
  const publicSql = postgres(env.DATABASE_URL, { max: 1, prepare: false, connection: { search_path: 'public' } })
  const anon = makeClient(env.SUPABASE_ANON_KEY)
  const service = makeClient(env.SUPABASE_SERVICE_KEY)
  const marker = `rls-${randomUUID().slice(0, 8)}`

  afterAll(async () => {
    await publicSql`delete from people where name = ${marker}`.catch(() => {})
    await publicSql.end()
  })

  it.each([process.env.DB_SCHEMA!, 'public'])('every app table in the %s schema has RLS enabled', async (schema) => {
    const rows = await publicSql`
      select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ${schema} and c.relname = any(${TABLES})`
    const found = rows.map((r) => r.relname).sort()
    expect(
      found,
      `Tables missing from schema "${schema}". For public, run \`supabase db reset\` to apply the migrations.`,
    ).toEqual([...TABLES].sort())
    expect(rows.filter((r) => !r.relrowsecurity).map((r) => r.relname)).toEqual([])
  })

  it('no app table has a policy', async () => {
    const rows = await publicSql`
      select schemaname, tablename from pg_policies
      where schemaname in (${process.env.DB_SCHEMA!}, 'public') and tablename = any(${TABLES})`
    expect(rows).toEqual([])
  })

  it('the anon key cannot read a row that exists in a public table', async () => {
    const [row] = await publicSql`insert into people (name) values (${marker}) returning id`
    const viaService = await service.from('people').select('id').eq('id', row.id)
    expect(viaService.data).toHaveLength(1)

    for (const table of TABLES) {
      const res = await anon.from(table).select('*')
      expect(res.data ?? [], table).toEqual([])
    }
    const viaAnon = await anon.from('people').select('id').eq('id', row.id)
    expect(viaAnon.data ?? []).toEqual([])
  })

  it('the anon key cannot write to a public table', async () => {
    const res = await anon.from('people').insert({ name: marker })
    expect(res.error).not.toBeNull()
  })
})

describe('storage buckets and realtime policy', () => {
  it('comment-images is private and avatars is public', async () => {
    const rows = await sql`select id, public from storage.buckets where id in ('comment-images', 'avatars')`
    expect(Object.fromEntries(rows.map((r) => [r.id, r.public]))).toEqual({ 'comment-images': false, avatars: true })
  })

  it('both buckets limit size to 10 MB and types to common images', async () => {
    const rows = await sql`
      select id, file_size_limit, allowed_mime_types from storage.buckets where id in ('comment-images', 'avatars')`
    expect(rows).toHaveLength(2)
    for (const r of rows) {
      expect(Number(r.file_size_limit)).toBe(10 * 1024 * 1024)
      expect([...r.allowed_mime_types].sort()).toEqual(['image/gif', 'image/jpeg', 'image/png', 'image/webp'])
    }
  })

  it('realtime.messages has no insert policy', async () => {
    const rows = await sql`
      select policyname, cmd from pg_policies
      where schemaname = 'realtime' and tablename = 'messages' and cmd in ('INSERT', 'ALL')`
    expect(rows).toEqual([])
  })
})

// The local config.toml has no switch for public Realtime access, so this
// covers the policy only: a signed-in user can join their own private channel
// and cannot join someone else's.
describe('realtime private channels', () => {
  const admin = makeClient(env.SUPABASE_SERVICE_KEY)
  const clients: SupabaseClient[] = []
  let a: { id: string; client: SupabaseClient }
  let b: { id: string }

  async function signedIn(): Promise<{ id: string; client: SupabaseClient }> {
    const email = `rt-${randomUUID().slice(0, 8)}@example.test`
    const created = await admin.auth.admin.createUser({ email, email_confirm: true })
    if (!created.data.user) throw new Error(`createUser failed: ${created.error?.message}`)
    const client = makeClient(env.SUPABASE_ANON_KEY)
    // Email-and-password sign-in is off at Supabase; use a one-time link, as the app does.
    const link = await admin.auth.admin.generateLink({ type: 'magiclink', email })
    const session = await client.auth.verifyOtp({ token_hash: link.data.properties!.hashed_token, type: 'email' })
    if (!session.data.session) throw new Error(`sign-in failed: ${session.error?.message}`)
    await client.realtime.setAuth(session.data.session.access_token)
    clients.push(client)
    return { id: created.data.user.id, client }
  }

  function join(client: SupabaseClient, topic: string): Promise<string> {
    return new Promise((resolve) => {
      const channel = client.channel(topic, { config: { private: true } })
      const timer = setTimeout(() => resolve('TIMED_OUT'), 8000)
      channel.subscribe((status) => {
        if (status === 'SUBSCRIBED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          clearTimeout(timer)
          resolve(status)
        }
      })
    })
  }

  beforeAll(async () => {
    a = await signedIn()
    b = await signedIn()
  })
  afterAll(async () => {
    await Promise.all(clients.map((c) => c.removeAllChannels()))
    await admin.auth.admin.deleteUser(a.id)
    await admin.auth.admin.deleteUser(b.id)
  })

  it("user A can join their own channel", async () => {
    expect(await join(a.client, `user:${a.id}`)).toBe('SUBSCRIBED')
  })

  it("user A cannot join user B's channel", async () => {
    expect(await join(a.client, `user:${b.id}`)).toBe('CHANNEL_ERROR')
  })
})
