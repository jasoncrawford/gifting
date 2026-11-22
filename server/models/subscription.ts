import { sql, type Db } from '../db.js'
import type { MutationCtx } from '../mutate.js'
import { Member } from './member.js'
import { Person } from './person.js'
import { ideaAccess } from '../policy/visibility.js'

type IdeaRef = { id: string; recipientId: string; suggestedBy: string }

// Who gets mail about an idea. Rows hold an explicit on or off; there is no row for
// someone who never chose. The recipient is never subscribed to an idea for themselves.
export class Subscription {
  private static async set(ctx: MutationCtx, ideaId: string, personId: string, state: 'on' | 'off', overwrite: boolean) {
    const [idea] = await ctx.tx`select recipient_id from ideas where id = ${ideaId}`
    if (!idea || idea.recipient_id === personId) return
    await ctx.tx`
      insert into idea_subscriptions (idea_id, person_id, state, created_at, updated_at)
      values (${ideaId}, ${personId}, ${state}, ${ctx.now}, ${ctx.now})
      on conflict (idea_id, person_id) do ${
        overwrite ? ctx.tx`update set state = excluded.state, updated_at = excluded.updated_at` : ctx.tx`nothing`
      }`
  }

  static on(ctx: MutationCtx, ideaId: string, personId: string): Promise<void> {
    return Subscription.set(ctx, ideaId, personId, 'on', true)
  }

  static off(ctx: MutationCtx, ideaId: string, personId: string): Promise<void> {
    return Subscription.set(ctx, ideaId, personId, 'off', true)
  }

  // Subscribes on an action such as suggesting or commenting. Someone who opted out stays out.
  static autoSubscribe(ctx: MutationCtx, ideaId: string, personId: string): Promise<void> {
    return Subscription.set(ctx, ideaId, personId, 'on', false)
  }

  static async isOn(ideaId: string, personId: string, db: Db = sql): Promise<boolean> {
    const [row] = await db`select 1 from idea_subscriptions where idea_id = ${ideaId} and person_id = ${personId} and state = 'on'`
    return !!row
  }

  // Subscribed current participants who may see the idea (so never the recipient), minus `excludeIds`.
  static async audienceFor(idea: IdeaRef, excludeIds: string[], db: Db = sql): Promise<Person[]> {
    const rows = await db<{ person_id: string; event_id: string }[]>`
      select s.person_id, o.event_id from idea_subscriptions s
      join ideas i on i.id = s.idea_id
      join occurrences o on o.id = i.occurrence_id
      join event_members m on m.event_id = o.event_id and m.person_id = s.person_id
      where s.idea_id = ${idea.id} and s.state = 'on' and m.participates and m.removed_at is null
      order by s.created_at, s.person_id`
    if (rows.length === 0) return []
    const facts = await Member.ideaFacts(rows[0].event_id, idea, db)
    const ids = rows
      .map((r) => r.person_id)
      .filter((id) => !excludeIds.includes(id) && ideaAccess(id, facts) === 'group')
    const people = new Map((await Person.getMany(ids, db)).map((p) => [p.id, p]))
    return ids.flatMap((id) => people.get(id) ?? [])
  }
}
