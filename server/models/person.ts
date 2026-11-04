import { sql, withTx, type Db } from '../db.js'

type Row = {
  id: string
  auth_user_id: string | null
  name: string
  email: string | null
  photo_path: string | null
  email_status: 'ok' | 'bounced' | 'complained'
  all_email_off: boolean
  photo_prompted_at: Date | null
  event_photo_prompted_at: Date | null
  created_at: Date
  updated_at: Date
}

export class Person {
  constructor(
    readonly id: string,
    readonly authUserId: string | null,
    readonly name: string,
    readonly email: string | null,
    readonly photoPath: string | null,
    readonly emailStatus: Row['email_status'],
    readonly allEmailOff: boolean,
    readonly photoPromptedAt: Date | null,
    readonly eventPhotoPromptedAt: Date | null,
    readonly createdAt: Date,
    readonly updatedAt: Date,
  ) {}

  static fromRow(r: Row): Person {
    return new Person(
      r.id,
      r.auth_user_id,
      r.name,
      r.email,
      r.photo_path,
      r.email_status,
      r.all_email_off,
      r.photo_prompted_at,
      r.event_photo_prompted_at,
      r.created_at,
      r.updated_at,
    )
  }

  static async get(id: string, tx: Db = sql): Promise<Person | null> {
    const [row] = await tx<Row[]>`select * from people where id = ${id}`
    return row ? Person.fromRow(row) : null
  }

  static async findByEmail(email: string, tx: Db = sql): Promise<Person | null> {
    const [row] = await tx<Row[]>`select * from people where lower(email) = lower(${email})`
    return row ? Person.fromRow(row) : null
  }

  static async findByAuthUser(authUserId: string, tx: Db = sql): Promise<Person | null> {
    const [row] = await tx<Row[]>`select * from people where auth_user_id = ${authUserId}`
    return row ? Person.fromRow(row) : null
  }

  // One email address means one person. The email is stored as given and
  // matched ignoring case.
  static async ensure(input: { name: string; email: string }, tx: Db = sql): Promise<Person> {
    const [inserted] = await tx<Row[]>`
      insert into people (name, email) values (${input.name}, ${input.email})
      on conflict (lower(email)) do nothing
      returning *`
    if (inserted) return Person.fromRow(inserted)
    const existing = await Person.findByEmail(input.email, tx)
    if (!existing) throw new Error('Person.ensure: row vanished after a conflict')
    return existing
  }

  // Folds this person into `target` and deletes this person. Where both are
  // members of one event, the rows combine (toggles ORed). Ideas this person
  // suggested for the target become the target's own ideas, by the data.
  async mergeInto(target: Person, tx?: Db): Promise<void> {
    if (!tx) return withTx((t) => this.mergeInto(target, t))
    const from = this.id
    const to = target.id
    if (from === to) return

    // Event memberships: combine where both exist, move the rest.
    await tx`
      update event_members t set
        gets_gifts = t.gets_gifts or s.gets_gifts,
        participates = t.participates or s.participates,
        digest_on = t.digest_on or s.digest_on,
        last_digest_at = greatest(t.last_digest_at, s.last_digest_at),
        removed_at = case when t.removed_at is null or s.removed_at is null then null
                          else greatest(t.removed_at, s.removed_at) end,
        updated_at = now()
      from event_members s
      where s.person_id = ${from} and t.person_id = ${to} and s.event_id = t.event_id`
    await tx`
      delete from event_members s
      using event_members t
      where s.person_id = ${from} and t.person_id = ${to} and s.event_id = t.event_id`
    await tx`update event_members set person_id = ${to} where person_id = ${from}`

    // Link tables with a composite key: drop what the target already has, then move.
    await tx`delete from idea_givers where person_id = ${from}
             and idea_id in (select idea_id from idea_givers where person_id = ${to})`
    await tx`update idea_givers set person_id = ${to} where person_id = ${from}`
    await tx`delete from comment_tags where person_id = ${from}
             and comment_id in (select comment_id from comment_tags where person_id = ${to})`
    await tx`update comment_tags set person_id = ${to} where person_id = ${from}`
    await tx`delete from idea_subscriptions where person_id = ${from}
             and idea_id in (select idea_id from idea_subscriptions where person_id = ${to})`
    await tx`update idea_subscriptions set person_id = ${to} where person_id = ${from}`

    await tx`update events set creator_id = ${to} where creator_id = ${from}`
    await tx`update ideas set recipient_id = ${to} where recipient_id = ${from}`
    await tx`update ideas set suggested_by = ${to} where suggested_by = ${from}`
    await tx`update ideas set decided_by = ${to} where decided_by = ${from}`
    await tx`update comments set author_id = ${to} where author_id = ${from}`
    await tx`update login_tokens set person_id = ${to} where person_id = ${from}`
    await tx`update reply_tokens set person_id = ${to} where person_id = ${from}`
    await tx`update email_outbox set person_id = ${to} where person_id = ${from}`
    await tx`update activity_log set actor_id = ${to} where actor_id = ${from}`

    // The target is now the recipient of some ideas they had subscriptions to,
    // or were givers of. Recipients don't follow or give their own gifts.
    await tx`delete from idea_subscriptions where person_id = ${to}
             and idea_id in (select id from ideas where recipient_id = ${to})`
    await tx`delete from idea_givers where person_id = ${to}
             and idea_id in (select id from ideas where recipient_id = ${to})`

    // Unique auth link: free it before handing it over.
    if (this.authUserId && !target.authUserId) {
      await tx`update people set auth_user_id = null where id = ${from}`
      await tx`update people set auth_user_id = ${this.authUserId}, updated_at = now() where id = ${to}`
    }
    await tx`delete from people where id = ${from}`
  }
}
