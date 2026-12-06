import type { TransactionSql } from 'postgres'
import { sql, type Db } from '../db.js'
import { HttpError } from '../http.js'
import { service } from '../supabase.js'
import { hash, LoginToken } from './login-token.js'
import { Member } from './member.js'
import { labelsFor, shortNameOf, storedShortName } from '../../shared/names.js'

type Row = {
  id: string
  auth_user_id: string | null
  name: string
  short_name: string | null
  email: string | null
  photo_path: string | null
  email_status: 'ok' | 'bounced' | 'complained'
  all_email_off: boolean
  photo_prompted_at: Date | null
  event_photo_prompted_at: Date | null
  photo_chosen_at: Date | null
  password_hash: string | null
  deleted_at: Date | null
  created_at: Date
  updated_at: Date
}

export class Person {
  constructor(
    readonly id: string,
    readonly authUserId: string | null,
    readonly name: string,
    // What they go by, if not the first word of their name. `shortName` is what they are called either way.
    readonly goesBy: string | null,
    readonly email: string | null,
    readonly photoPath: string | null,
    readonly emailStatus: Row['email_status'],
    readonly allEmailOff: boolean,
    readonly photoPromptedAt: Date | null,
    readonly eventPhotoPromptedAt: Date | null,
    readonly photoChosenAt: Date | null,
    readonly passwordHash: string | null,
    readonly deletedAt: Date | null,
    readonly createdAt: Date,
    readonly updatedAt: Date,
  ) {}

  static fromRow(r: Row): Person {
    return new Person(
      r.id,
      r.auth_user_id,
      r.name,
      r.short_name,
      r.email,
      r.photo_path,
      r.email_status,
      r.all_email_off,
      r.photo_prompted_at,
      r.event_photo_prompted_at,
      r.photo_chosen_at,
      r.password_hash,
      r.deleted_at,
      r.created_at,
      r.updated_at,
    )
  }

  // forUpdate locks the row until the transaction ends, for a check that a write depends on.
  static async get(id: string, tx: Db = sql, forUpdate = false): Promise<Person | null> {
    const [row] = await tx<Row[]>`select * from people where id = ${id} ${forUpdate ? tx`for update` : tx``}`
    return row ? Person.fromRow(row) : null
  }

  static async getMany(ids: string[], tx: Db = sql): Promise<Person[]> {
    if (ids.length === 0) return []
    const rows = await tx<Row[]>`select * from people where id in ${tx(ids)}`
    return rows.map(Person.fromRow)
  }

  // A person with no email, who can only get gifts.
  static async createGiftsOnly(name: string, tx: Db = sql): Promise<Person> {
    const [row] = await tx<Row[]>`insert into people (name) values (${name}) returning *`
    return Person.fromRow(row)
  }

  // A stored photo is an object in the avatars bucket; a Google one is already a URL.
  get photoUrl(): string | null {
    if (!this.photoPath) return null
    return /^https?:\/\//.test(this.photoPath)
      ? this.photoPath
      : service.storage.from('avatars').getPublicUrl(this.photoPath).data.publicUrl
  }

  // A deleted account: only a husk is kept, as the author of comments that stay.
  get shortName(): string {
    return shortNameOf(this.name, this.goesBy)
  }

  // What to call each person seen on the event, current or removed, told apart where two would look alike.
  static async labelsOn(eventId: string, tx: Db = sql): Promise<Labels> {
    const rows = await tx<Row[]>`
      select p.* from people p join event_members m on m.person_id = p.id where m.event_id = ${eventId}`
    const labels = labelsFor(rows.map((r) => Person.fromRow(r)).map(personRef))
    return (p) => labels.get(p.id) ?? p.shortName
  }

  get isDeleted(): boolean {
    return this.deletedAt !== null
  }

  // Signed up but hasn't given a name yet: the app asks for one before anything else.
  get needsName(): boolean {
    return this.name === ''
  }

  // Signing in is what creates the login, so until then anyone on an event can correct the name.
  get hasSignedIn(): boolean {
    return this.authUserId !== null
  }

  // People who share a live event with the viewer, where the viewer participates and
  // the other person is still on the list.
  static async contactsOf(viewerId: string, tx: Db = sql, only?: string): Promise<Person[]> {
    const rows = await tx<Row[]>`
      select p.* from people p
      where p.id <> ${viewerId} and (${only ?? null}::uuid is null or p.id = ${only ?? null}::uuid) and exists (
        select 1 from event_members t
        join event_members v on v.event_id = t.event_id and v.person_id = ${viewerId}
          and v.participates and v.removed_at is null
        join events e on e.id = t.event_id and e.deleted_at is null
        where t.person_id = p.id and t.removed_at is null)
      order by p.name, p.id`
    return rows.map(Person.fromRow)
  }

  // True when the other person is one of the viewer's contacts (see contactsOf).
  static async isContactOf(viewerId: string, otherId: string, tx: Db = sql): Promise<boolean> {
    return (await Person.contactsOf(viewerId, tx, otherId)).length > 0
  }

  static async findByEmail(email: string, tx: Db = sql): Promise<Person | null> {
    const [row] = await tx<Row[]>`select * from people where lower(email) = lower(${email})`
    return row ? Person.fromRow(row) : null
  }

  static async findByAuthUser(authUserId: string, tx: Db = sql): Promise<Person | null> {
    const [row] = await tx<Row[]>`select * from people where auth_user_id = ${authUserId}`
    return row ? Person.fromRow(row) : null
  }

  // An email link and its owner as they are right now, read in one statement. The person returned
  // is what a session must be issued from: reading them separately could give an address that took
  // effect after the link was checked. `bound` means the owner still has the address the link was
  // mailed to, so a link that outlived a merge or a correction, however it was timed, is not bound.
  static async forEmailLink(token: string, tx: Db = sql): Promise<{ person: Person; next: string; expiresAt: Date; bound: boolean } | null> {
    const [row] = await tx<(Row & { link_next: string; link_expires_at: Date; link_bound: boolean | null })[]>`
      select p.*, t.next as link_next, t.expires_at as link_expires_at, lower(p.email) = t.sent_to as link_bound
      from login_tokens t join people p on p.id = t.person_id
      where t.token_hash = ${hash(token)} and t.purpose = 'email_link'`
    if (!row) return null
    return { person: Person.fromRow(row), next: row.link_next, expiresAt: row.link_expires_at, bound: row.link_bound === true }
  }

  // One email address means one person. The email is stored as given and
  // matched ignoring case. Sign-up creates a person with no name yet (they give it on the welcome
  // page); if someone invites that address first, the name they enter fills the gap. A name the
  // person or an inviter already gave is never replaced here.
  static async ensure(input: { name: string; email: string }, tx: Db = sql): Promise<Person> {
    const [inserted] = await tx<Row[]>`
      insert into people (name, email) values (${input.name}, ${input.email})
      on conflict (lower(email)) do nothing
      returning *`
    if (inserted) return Person.fromRow(inserted)
    const existing = await Person.findByEmail(input.email, tx)
    if (!existing) throw new Error('Person.ensure: row vanished after a conflict')
    // Only then is the row written (and locked): a plain conflict locks nothing, as before.
    if (existing.needsName && input.name) {
      const [named] = await tx<Row[]>`
        update people set name = ${input.name}, updated_at = now() where id = ${existing.id} and name = '' returning *`
      if (named) return Person.fromRow(named)
      return (await Person.get(existing.id, tx)) ?? existing
    }
    return existing
  }

  // Changes only the fields given, in one statement.
  async update(
    fields: {
      name?: string
      goesBy?: string | null
      photoPath?: string | null
      allEmailOff?: boolean
      photoPromptedAt?: Date
      eventPhotoPromptedAt?: Date
      photoChosenAt?: Date
      passwordHash?: string
    },
    at: Date,
    tx: Db = sql,
  ): Promise<void> {
    const columns: Record<string, unknown> = {
      name: fields.name,
      short_name: fields.goesBy,
      photo_path: fields.photoPath,
      all_email_off: fields.allEmailOff,
      photo_prompted_at: fields.photoPromptedAt,
      event_photo_prompted_at: fields.eventPhotoPromptedAt,
      photo_chosen_at: fields.photoChosenAt,
      password_hash: fields.passwordHash,
    }
    const set: Record<string, unknown> = { updated_at: at }
    for (const [k, v] of Object.entries(columns)) if (v !== undefined) set[k] = v
    await tx`update people set ${tx(set as Record<string, never>)} where id = ${this.id}`
  }

  // True when a Supabase auth user other than `exceptAuthUserId` holds the address, even with no
  // person row behind it. Checked first because Supabase answers such a clash with a raw 500.
  static async authEmailTaken(email: string, exceptAuthUserId: string | null, tx: Db = sql): Promise<boolean> {
    const rows = await tx`
      select 1 from auth.users
      where lower(email) = lower(${email}) and id is distinct from ${exceptAuthUserId}::uuid`
    return rows.length > 0
  }

  // The address changes together with its bounce state, which belonged to the old one.
  async changeEmail(email: string, at: Date, tx: Db = sql): Promise<void> {
    await tx`update people set email = ${email}, email_status = 'ok', updated_at = ${at} where id = ${this.id}`
  }

  // Someone else gives this person an address, or corrects one that bounced. Links already sent belong
  // to whoever held the old address, who must not get in once the account answers to a new one.
  async correctEmail(email: string, at: Date, tx: Db): Promise<void> {
    await this.endLinks(at, tx)
    // Only while nobody has signed in: a login made meanwhile belongs to the old address.
    const changed = await tx`
      update people set email = ${email}, email_status = 'ok', updated_at = ${at}
      where id = ${this.id} and auth_user_id is null returning id`
    if (changed.length === 0) throw new HttpError(403, { error: 'This person has already signed in.' })
    // An opt-out came from whoever held the old address, so a new one starts with mail on.
    if (this.email?.toLowerCase() === email.toLowerCase()) return
    await tx`update people set all_email_off = false, updated_at = ${at} where id = ${this.id}`
    await tx`update event_members set digest_on = true, updated_at = ${at} where person_id = ${this.id}`
  }

  // Ends every sign-in link and reply address this person still holds.
  private async endLinks(at: Date, tx: Db): Promise<void> {
    await LoginToken.expireOpen(this.id, at, tx)
    await tx`update reply_tokens set revoked_at = ${at}, updated_at = ${at}
             where person_id = ${this.id} and revoked_at is null`
  }

  // A provider's report that mail to an address can't be delivered. Matches the person who holds
  // the address now, ignoring case. Idempotent and safe in any order: a complaint is never
  // replaced by a bounce, and only a change returns the person (so only a change is announced).
  static async markUndeliverable(
    email: string,
    status: 'bounced' | 'complained',
    at: Date,
    tx: Db = sql,
  ): Promise<string | null> {
    const [row] = await tx`
      update people set email_status = ${status}, updated_at = ${at}
      where lower(email) = lower(${email}) and deleted_at is null
        and email_status = any(${status === 'bounced' ? ['ok'] : ['ok', 'bounced']})
      returning id`
    return row ? (row.id as string) : null
  }

  // Leaves the row in place so comments keep a "Former member" author, and
  // detaches everything else. Events they created go to the earliest-added
  // participant who remains. Returns the events whose people or creator changed.
  async anonymize(at: Date, tx: Db): Promise<{ left: string[]; handedOver: string[] }> {
    const left = (
      await tx`select event_id from event_members where person_id = ${this.id} and removed_at is null`
    ).map((r) => r.event_id as string)
    const handedOver: string[] = []
    for (const { id } of await tx`select id from events where creator_id = ${this.id}`) {
      const heir = await Member.heir(id, this.id, tx)
      if (!heir) continue
      await tx`update events set creator_id = ${heir}, updated_at = ${at} where id = ${id}`
      handedOver.push(id)
    }
    await tx`update event_members set removed_at = ${at}, updated_at = ${at}
             where person_id = ${this.id} and removed_at is null`
    await this.endLinks(at, tx)
    await tx`update people set name = 'Former member', short_name = null, email = null, photo_path = null, photo_chosen_at = null, auth_user_id = null,
               password_hash = null, all_email_off = true, photo_prompted_at = null,
               event_photo_prompted_at = null, deleted_at = ${at}, updated_at = ${at}
             where id = ${this.id}`
    return { left, handedOver }
  }

  // Folds this person into `target` and deletes this person. Where both are
  // members of one event, the rows combine: toggles are ORed when both are
  // active or both removed, and a removed row contributes nothing to an active
  // one. Ideas this person suggested for the target become the target's own
  // ideas, by the data. Needs a transaction so a merge is atomic.
  // Links this person held die here, and their rows go with the target only because a token needs
  // an owner: whoever holds one must never get in as the target.
  async mergeInto(target: Person, at: Date, tx: TransactionSql): Promise<void> {
    const from = this.id
    const to = target.id
    if (from === to) return

    await this.endLinks(at, tx)

    // Event memberships: combine where both exist, move the rest.
    // Both active or both removed: OR the toggles. Otherwise the active row's win.
    await tx`
      update event_members t set
        gets_gifts = case when (t.removed_at is null) = (s.removed_at is null) then t.gets_gifts or s.gets_gifts
                          when t.removed_at is null then t.gets_gifts else s.gets_gifts end,
        participates = case when (t.removed_at is null) = (s.removed_at is null) then t.participates or s.participates
                            when t.removed_at is null then t.participates else s.participates end,
        digest_on = case when (t.removed_at is null) = (s.removed_at is null) then t.digest_on or s.digest_on
                         when t.removed_at is null then t.digest_on else s.digest_on end,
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
    // A Message-ID is the sender's choice and unique per author, so both people may have used one.
    await tx`update comments set email_message_id = null
             where author_id = ${from} and email_message_id in
               (select email_message_id from comments where author_id = ${to} and email_message_id is not null)`
    await tx`update comments set author_id = ${to} where author_id = ${from}`
    await tx`update login_tokens set person_id = ${to} where person_id = ${from}`
    await tx`update reply_tokens set person_id = ${to} where person_id = ${from}`
    await tx`update email_outbox set person_id = ${to} where person_id = ${from}`
    await tx`update activity_log set actor_id = ${to} where actor_id = ${from}`

    // Ideas that were the merged person's own, or suggested by them for the
    // target, are now the target's own ideas: give any without a position one,
    // after the recipient's existing own ideas in that occurrence.
    await tx`
      with fresh as (
        select id, occurrence_id,
               row_number() over (partition by occurrence_id order by group_position, created_at, id) as rn
        from ideas
        where recipient_id = ${to} and suggested_by = ${to} and recipient_position is null)
      update ideas i set
        recipient_position = coalesce((select max(x.recipient_position) from ideas x
                                       where x.occurrence_id = i.occurrence_id and x.recipient_id = ${to}), 0) + fresh.rn
      from fresh where i.id = fresh.id`

    // The target is now the recipient of some ideas they had subscriptions to,
    // were givers of, or were tagged on. Recipients don't follow or give their own gifts.
    await tx`delete from idea_subscriptions where person_id = ${to}
             and idea_id in (select id from ideas where recipient_id = ${to})`
    await tx`delete from idea_givers where person_id = ${to}
             and idea_id in (select id from ideas where recipient_id = ${to})`
    await tx`delete from comment_tags where person_id = ${to}
             and comment_id in (select c.id from comments c join ideas i on i.id = c.idea_id
                                where i.recipient_id = ${to})`
    // Reply addresses for ideas now hidden from the target must stop working.
    await tx`update reply_tokens set revoked_at = now()
             where person_id = ${to} and revoked_at is null
             and idea_id in (select id from ideas where recipient_id = ${to} and suggested_by <> ${to})`

    // Unique auth link: free it before handing it over.
    if (this.authUserId && !target.authUserId) {
      await tx`update people set auth_user_id = null where id = ${from}`
      await tx`update people set auth_user_id = ${this.authUserId}, updated_at = now() where id = ${to}`
    }
    await tx`delete from people where id = ${from}`
  }
}

// What a request says someone goes by, as kept: null for blank or the same as their first name.
export function parseShortName(value: unknown, name: string): string | null {
  if (value !== null && typeof value !== 'string') throw new HttpError(400, { error: 'Enter what they go by.' })
  const kept = storedShortName(name, value ?? '')
  if (kept && kept.length > 50) throw new HttpError(400, { error: 'Keep it to 50 characters or fewer.' })
  return kept
}

// What to call a person on one event.
export type Labels = (p: { id: string; shortName: string }) => string

// What anyone on an event may see of a person. Never an email address.
export type PersonRef = { id: string; name: string; shortName: string; photoUrl: string | null }
export const personRef = (p: Person): PersonRef => ({ id: p.id, name: p.name, shortName: p.shortName, photoUrl: p.photoUrl })
