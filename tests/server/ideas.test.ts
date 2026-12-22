import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { app } from '../../server/app.js'
import { backgroundSettled } from '../../server/background.js'
import { sql, withTx } from '../../server/db.js'
import { Idea } from '../../server/models/idea.js'
import { Person } from '../../server/models/person.js'
import { Subscription } from '../../server/models/subscription.js'
import { mutate } from '../../server/mutate.js'
import { setSignalerForTest, type SignalMessage } from '../../server/realtime/signal.js'
import { bearer, tokenFor } from './helpers/auth.js'
import {
  birthdayFixture,
  christmasFixture,
  mothersDayFixture,
  type Fixture,
  type FixturePerson,
} from './helpers/fixtures.js'

afterEach(() => setSignalerForTest())

type Any = Fixture<string, string>

async function call(token: string | null, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? bearer(token) : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  await backgroundSettled()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, text, json, headers: [...res.headers.entries()].sort() }
}

// Tokens for the people in a fixture who have an email.
async function tokens(f: Any): Promise<Record<string, string>> {
  const withEmail = (Object.entries(f.people) as [string, FixturePerson][]).filter(([, p]) => p.email)
  return Object.fromEntries(await Promise.all(withEmail.map(async ([key, p]) => [key, await tokenFor(p)])))
}

const view = (f: Any, token: string) => call(token, 'GET', `/occurrences/${f.occurrenceId}/view`)
const addIdea = (f: Any, token: string, recipientId: string, title: unknown) =>
  call(token, 'POST', `/occurrences/${f.occurrenceId}/ideas`, { recipientId, title })
const move = (token: string, id: string, body: object) => call(token, 'POST', `/ideas/${id}/move`, body)

const titlesOf = (v: any, recipientId?: string) =>
  v.json.recipients.flatMap((r: any) => r.ideas).filter((i: any) => !recipientId || i.recipientId === recipientId).map((i: any) => i.title)
const cardOf = (v: any, personId: string) => v.json.recipients.find((r: any) => r.person.id === personId)
const positions = async (f: Any, recipientId: string) =>
  Object.fromEntries(
    (await sql`select id, group_position, recipient_position from ideas where occurrence_id = ${f.occurrenceId} and recipient_id = ${recipientId}`)
      .map((r) => [r.id, [r.group_position, r.recipient_position]]),
  )

describe('the viewer-shaped event view', () => {
  it('shows each person exactly what the secrecy table allows, in all three worked examples', async () => {
    for (const make of [christmasFixture, birthdayFixture, mothersDayFixture] as (() => Promise<Any>)[]) {
      const f = await make()
      const t = await tokens(f)
      const members = await sql`select person_id, gets_gifts, participates from event_members where event_id = ${f.eventId} order by created_at, id`
      const all = Object.values(f.ideas)
      for (const m of members.filter((m) => m.participates)) {
        const key = Object.keys(f.people).find((k) => f.people[k].id === m.person_id)!
        const v = await view(f, t[key])
        expect(v.status).toBe(200)
        expect(Object.keys(v.json).sort()).toEqual(['recipients', 'wishList'])
        // The viewer never has a card for themselves.
        expect(v.json.recipients.some((r: any) => r.person.id === m.person_id)).toBe(false)

        const hidden = all.filter((i) => i.recipientId === m.person_id && i.suggestedBy !== m.person_id)
        const own = all.filter((i) => i.recipientId === m.person_id && i.suggestedBy === m.person_id)
        for (const i of hidden) expect(v.text, `${key} must not see "${i.title}"`).not.toContain(i.title)
        expect(v.text).not.toContain('updated_at')
        expect(v.text).not.toContain('email_subject')

        if (m.gets_gifts) {
          expect(v.json.wishList.map((i: any) => i.title).sort()).toEqual(own.map((i) => i.title).sort())
          for (const i of v.json.wishList) expect(Object.keys(i).sort()).toEqual(['id', 'title', 'withdrawn'])
          const wish = JSON.stringify(v.json.wishList)
          for (const word of ['decision', 'givers', 'commentCount']) expect(wish).not.toContain(word)
        } else {
          expect(v.json.wishList).toBeNull()
        }

        const expected = all.filter((i) => i.recipientId !== m.person_id).map((i) => i.title).sort()
        const recipientsOnList = members.filter((x) => x.gets_gifts && x.person_id !== m.person_id).map((x) => x.person_id)
        expect(titlesOf(v).sort()).toEqual(expected)
        expect(v.json.recipients.map((r: any) => r.person.id)).toEqual(recipientsOnList)
      }
    }
  })

  it('matches the worked examples', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const priya = await view(f, t.priya)
    expect(priya.json.wishList).toEqual([{ id: f.ideas.bootsForPriya.id, title: 'Waterproof boots', withdrawn: false }])
    expect(titlesOf(priya).sort()).toEqual(['Jigsaw puzzle', 'Wooden dollhouse'])
    expect(cardOf(priya, f.people.zoe.id).ideas[0].isOwn).toBe(false)

    const alex = await view(f, t.alex)
    expect(alex.json.wishList).toEqual([])
    const boots = cardOf(alex, f.people.priya.id).ideas.find((i: any) => i.title === 'Waterproof boots')
    expect(boots).toMatchObject({ isOwn: true, decision: 'yes', commentCount: 3, sunk: false, withdrawn: false })
    expect(boots.givers.map((g: any) => g.id)).toEqual([f.people.sam.id])
    expect(Object.keys(boots.givers[0]).sort()).toEqual(['id', 'name', 'photoUrl', 'shortName'])
    expect(Object.keys(boots).sort()).toEqual(
      ['canDelete', 'canRename', 'commentCount', 'decision', 'firstComment', 'givers', 'id', 'isOwn', 'recipientId', 'suggestedBy', 'sunk', 'title', 'withdrawn'])

    // What the viewer may do: the creator may delete anyone's, a suggester their own, and nobody
    // but the recipient touches an idea the recipient wrote.
    expect(boots).toMatchObject({ canDelete: false, canRename: false })
    expect(cardOf(alex, f.people.priya.id).ideas.find((i: any) => i.title === 'Wool scarf')).toMatchObject({ canDelete: true, canRename: true })
    expect(cardOf(priya, f.people.zoe.id).ideas[0]).toMatchObject({ canDelete: true, canRename: true })
    expect(cardOf(priya, f.people.ruth.id).ideas[0]).toMatchObject({ canDelete: false, canRename: true })

    // Zoe doesn't participate: no access at all, but she has a card for the others.
    expect(cardOf(alex, f.people.zoe.id).ideas.map((i: any) => i.title)).toEqual(['Wooden dollhouse'])

    const mothers = await mothersDayFixture()
    const mt = await tokens(mothers)
    const ruth = await view(mothers, mt.ruth)
    expect(ruth.json.wishList.map((i: any) => i.title)).toEqual(['Garden book'])
    expect(ruth.text).not.toContain('Spa day')
    const mAlex = await view(mothers, mt.alex)
    expect(mAlex.json.wishList).toBeNull()
    // A recipient with no ideas still has a card.
    expect(cardOf(mAlex, mothers.people.dana.id).ideas).toEqual([])
  })

  it('previews the first comment that is not deleted', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const priya = await view(f, t.priya)
    expect(cardOf(priya, f.people.zoe.id).ideas[0].firstComment).toEqual({
      author: { id: f.people.alex.id, name: expect.any(String), shortName: expect.any(String), photoUrl: null },
      body: 'Maybe the smaller one.',
      photos: 0,
    })
    expect(cardOf(priya, f.people.ruth.id).ideas.find((i: any) => i.title === 'Jigsaw puzzle').firstComment).toBeNull()

    await sql`update comments set deleted_at = now() where id = ${f.ideas.dollhouseForZoe.commentIds[0]}`
    expect(cardOf(await view(f, t.priya), f.people.zoe.id).ideas[0].firstComment).toBeNull()
  })

  it('counts only comments that are not deleted', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    await sql`update comments set deleted_at = now() where id = ${f.ideas.scarfForPriya.commentIds[0]}`
    const v = await view(f, t.alex)
    expect(cardOf(v, f.people.priya.id).ideas.find((i: any) => i.title === 'Wool scarf').commentCount).toBe(1)
  })

  it('hides ideas for a recipient whose gets gifts is off, and restores them when it is back on', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const before = await view(f, t.alex)
    expect(titlesOf(before)).toContain('Jigsaw puzzle')

    await sql`update event_members set gets_gifts = false where event_id = ${f.eventId} and person_id = ${f.people.ruth.id}`
    const off = await view(f, t.alex)
    expect(off.text).not.toContain('Jigsaw puzzle')
    expect(cardOf(off, f.people.ruth.id)).toBeUndefined()
    const ruth = await view(f, t.ruth)
    expect(ruth.json.wishList).toBeNull()

    await sql`update event_members set gets_gifts = false where event_id = ${f.eventId} and person_id = ${f.people.priya.id}`
    const priya = await view(f, t.priya)
    expect(priya.json.wishList).toBeNull()
    expect(priya.text).not.toContain('Waterproof boots')

    await sql`update event_members set gets_gifts = true where event_id = ${f.eventId} and person_id in ${sql([f.people.ruth.id, f.people.priya.id])}`
    expect(await view(f, t.alex)).toMatchObject({ text: before.text })
    expect((await view(f, t.priya)).json.wishList).toHaveLength(1)
  })
})

describe('hidden and nonexistent look the same', () => {
  it('answers a hidden idea, a random id and a non-member with identical 404s', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const outsider = await tokenFor((await Person.ensure({ name: 'Out', email: `out-${randomUUID().slice(0, 8)}@example.test` })))
    const scarf = f.ideas.scarfForPriya.id
    const requests: [string, (id: string) => Promise<any>][] = [
      ['rename', (id) => call(t.priya, 'PATCH', `/ideas/${id}`, { title: 'x' })],
      ['move', (id) => move(t.priya, id, { afterId: f.ideas.bootsForPriya.id })],
    ]
    for (const [, run] of requests) {
      const hidden = await run(scarf)
      const missing = await run(randomUUID())
      const malformed = await run('not-a-uuid')
      expect(hidden.status).toBe(404)
      for (const other of [missing, malformed]) {
        expect(other.status).toBe(404)
        expect(other.text).toBe(hidden.text)
        expect(other.headers).toEqual(hidden.headers)
      }
    }
    // A non-member asking about a real, visible idea gets the same bytes too.
    const base = await call(t.priya, 'PATCH', `/ideas/${scarf}`, { title: 'x' })
    const nonMember = await call(outsider, 'PATCH', `/ideas/${f.ideas.puzzleForRuth.id}`, { title: 'x' })
    expect(nonMember.text).toBe(base.text)
    expect(nonMember.headers).toEqual(base.headers)

    const viewBase = await call(outsider, 'GET', `/occurrences/${f.occurrenceId}/view`)
    const viewMissing = await call(outsider, 'GET', `/occurrences/${randomUUID()}/view`)
    expect(viewBase.status).toBe(404)
    const same = (a: any, b: any) => expect([a.status, a.headers, a.text]).toEqual([b.status, b.headers, b.text])
    same(viewMissing, viewBase)
    same(await call(t.alex, 'GET', `/occurrences/${randomUUID()}/view`), viewBase)
    // A non-member posting to a real occurrence gets the same answer as for one that doesn't exist.
    same(await call(outsider, 'POST', `/occurrences/${f.occurrenceId}/ideas`, {}), viewBase)
    same(await call(outsider, 'POST', `/occurrences/${randomUUID()}/ideas`, {}), viewBase)
    // Nobody without a token gets in.
    expect((await call(null, 'GET', `/occurrences/${f.occurrenceId}/view`)).status).toBe(401)
  })

  it('treats a deleted event and a removed member as non-members', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const missing = await call(t.alex, 'GET', `/occurrences/${randomUUID()}/view`)
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.sam.id}`
    const same = (a: any) => expect([a.status, a.headers, a.text]).toEqual([missing.status, missing.headers, missing.text])
    same(await view(f, t.sam))
    await sql`update events set deleted_at = now() where id = ${f.eventId}`
    same(await view(f, t.alex))
    same(await call(t.alex, 'PATCH', `/ideas/${f.ideas.puzzleForRuth.id}`, { title: 'x' }))
  })

  it('has Idea.visible return null for hidden and nonexistent ideas alike', async () => {
    const f = await christmasFixture()
    const priya = (await Person.get(f.people.priya.id))!
    const alex = (await Person.get(f.people.alex.id))!
    expect(await Idea.visible(priya, f.ideas.scarfForPriya.id)).toBeNull()
    expect(await Idea.visible(priya, randomUUID())).toBeNull()
    expect(await Idea.visible(priya, 'nope')).toBeNull()
    const own = await Idea.visible(priya, f.ideas.bootsForPriya.id)
    expect(own).toMatchObject({ access: 'own', idea: { id: f.ideas.bootsForPriya.id, title: 'Waterproof boots', withdrawn: false } })
    expect(Object.keys(own!.idea).sort()).toEqual(['id', 'title', 'withdrawn'])
    expect(own!.context).toMatchObject({ eventId: f.eventId, eventTitle: 'Christmas', recipient: { name: 'Priya' }, suggestedBy: { name: 'Priya' } })
    const group = await Idea.visible(alex, f.ideas.scarfForPriya.id)
    expect(group?.access).toBe('group')
    expect(group?.context).toMatchObject({ recipient: { name: 'Priya' }, suggestedBy: { name: 'Alex' } })
    // Not a participant: Zoe.
    expect(await Idea.visible((await Person.get(f.people.zoe.id))!, f.ideas.dollhouseForZoe.id)).toBeNull()
  })
})

describe('GET /ideas/:id', () => {
  it('answers a group viewer with the idea and its context, a recipient with the three own fields, and hides the rest identically', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const group = await call(t.alex, 'GET', `/ideas/${f.ideas.scarfForPriya.id}`)
    expect(group.status).toBe(200)
    expect(group.json).toMatchObject({
      access: 'group',
      idea: { title: 'Wool scarf', canDelete: true, canRename: true, decision: 'yes', givers: [{ name: 'Alex' }] },
      context: { eventId: f.eventId, eventTitle: 'Christmas', recipient: { name: 'Priya' } },
    })
    const own = await call(t.priya, 'GET', `/ideas/${f.ideas.bootsForPriya.id}`)
    expect(own.json.access).toBe('own')
    expect(Object.keys(own.json.idea).sort()).toEqual(['id', 'title', 'withdrawn'])
    expect(own.text).not.toMatch(/Sam|Alex|decision|giver/i)

    const unknown = await call(t.priya, 'GET', `/ideas/${randomUUID()}`)
    const hidden = await call(t.priya, 'GET', `/ideas/${f.ideas.scarfForPriya.id}`)
    expect(unknown.status).toBe(404)
    expect({ ...hidden, headers: undefined }).toEqual({ ...unknown, headers: undefined })
    expect((await call(null, 'GET', `/ideas/${f.ideas.scarfForPriya.id}`)).status).toBe(401)
  })
})

describe('ordering', () => {
  it('sinks "no" and withdrawn ideas, and returns them to their place when reversed', async () => {
    const f = await mothersDayFixture()
    const t = await tokens(f)
    const order = async () => titlesOf(await view(f, t.alex), f.people.ruth.id)
    expect(await order()).toEqual(['Spa day', 'Garden book'])
    await sql`update ideas set decision = 'no' where id = ${f.ideas.spaForRuth.id}`
    expect(await order()).toEqual(['Garden book', 'Spa day'])
    const sunk = cardOf(await view(f, t.alex), f.people.ruth.id).ideas
    expect(sunk.map((i: any) => i.sunk)).toEqual([false, true])
    await sql`update ideas set decision = 'considering' where id = ${f.ideas.spaForRuth.id}`
    expect(await order()).toEqual(['Spa day', 'Garden book'])
    await sql`update ideas set withdrawn_at = now() where id = ${f.ideas.spaForRuth.id}`
    const withdrawn = cardOf(await view(f, t.alex), f.people.ruth.id).ideas
    expect(withdrawn.map((i: any) => [i.title, i.sunk, i.withdrawn])).toEqual([['Garden book', false, false], ['Spa day', true, true]])
    await sql`update ideas set withdrawn_at = null where id = ${f.ideas.spaForRuth.id}`
    expect(await order()).toEqual(['Spa day', 'Garden book'])
  })

  it("sorts a wish list on withdrawn and the recipient's own order only", async () => {
    const f = await mothersDayFixture()
    const t = await tokens(f)
    const second = (await addIdea(f, t.ruth, f.people.ruth.id, 'Seeds')).json.id
    await sql`update ideas set withdrawn_at = now() where id = ${f.ideas.bookForRuth.id}`
    await sql`update ideas set decision = 'no' where id = ${second}`
    const wish = (await view(f, t.ruth)).json.wishList
    expect(wish.map((i: any) => [i.title, i.withdrawn])).toEqual([['Seeds', false], ['Garden book', true]])
  })

  it('leaves the recipient wish list and the whole view byte-identical under hidden activity', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    await addIdea(f, t.priya, f.people.priya.id, 'Second boots')
    const before = await view(f, t.priya)
    const wishBefore = JSON.stringify(before.json.wishList)
    const boots = f.ideas.bootsForPriya.id
    const scarf = f.ideas.scarfForPriya.id

    await sql`update ideas set decision = 'no' where id = ${boots}`
    expect(JSON.stringify((await view(f, t.priya)).json.wishList)).toBe(wishBefore)
    await sql`update ideas set decision = 'yes' where id = ${boots}`
    expect((await move(t.alex, boots, { beforeId: scarf })).status).toBe(200)
    expect((await move(t.sam, scarf, { afterId: boots })).status).toBe(200)
    expect(JSON.stringify((await view(f, t.priya)).json.wishList)).toBe(wishBefore)

    // More hidden activity: a new idea for Priya, a rename, a comment, a decision, a giver.
    expect((await addIdea(f, t.sam, f.people.priya.id, 'Surprise trip')).status).toBe(201)
    expect((await call(t.alex, 'PATCH', `/ideas/${scarf}`, { title: 'Grey wool scarf' })).status).toBe(200)
    await sql`insert into comments (idea_id, author_id, body) values (${scarf}, ${f.people.sam.id}, 'More hidden talk')`
    await sql`update ideas set decision = 'no', decided_by = ${f.people.sam.id}, decided_at = now() where id = ${scarf}`
    await sql`insert into idea_givers (idea_id, person_id) values (${scarf}, ${f.people.dana.id}) on conflict do nothing`
    const after = await view(f, t.priya)
    expect(after.text).toBe(before.text)
    expect(after.text).not.toContain('Surprise trip')
    expect(after.text).not.toContain('Grey wool scarf')
  })

  it("changes only recipient_position for a recipient's reorder, and only group_position for a group reorder", async () => {
    const f = await mothersDayFixture()
    const t = await tokens(f)
    const a = f.ideas.bookForRuth.id
    const b = (await addIdea(f, t.ruth, f.people.ruth.id, 'Seeds')).json.id
    const c = (await addIdea(f, t.ruth, f.people.ruth.id, 'Gloves')).json.id
    const spa = f.ideas.spaForRuth.id
    expect((await view(f, t.ruth)).json.wishList.map((i: any) => i.title)).toEqual(['Garden book', 'Seeds', 'Gloves'])
    const groupBefore = titlesOf(await view(f, t.alex), f.people.ruth.id)
    const posBefore = await positions(f, f.people.ruth.id)

    expect((await move(t.ruth, c, { beforeId: a })).status).toBe(200)
    expect((await view(f, t.ruth)).json.wishList.map((i: any) => i.title)).toEqual(['Gloves', 'Garden book', 'Seeds'])
    expect(titlesOf(await view(f, t.alex), f.people.ruth.id)).toEqual(groupBefore)
    const posMid = await positions(f, f.people.ruth.id)
    for (const id of Object.keys(posBefore)) expect(posMid[id][0]).toBe(posBefore[id][0])
    expect(posMid[c][1]).not.toBe(posBefore[c][1])
    expect(posMid[spa][1]).toBe(posBefore[spa][1])

    const wishBefore = (await view(f, t.ruth)).text
    expect((await move(t.sam, c, { beforeId: spa })).status).toBe(200)
    expect(titlesOf(await view(f, t.alex), f.people.ruth.id)).toEqual(['Gloves', 'Spa day', 'Garden book', 'Seeds'])
    expect((await view(f, t.ruth)).text).toBe(wishBefore)
    const posAfter = await positions(f, f.people.ruth.id)
    for (const id of Object.keys(posMid)) expect(posAfter[id][1]).toBe(posMid[id][1])
    expect(posAfter[c][0]).not.toBe(posMid[c][0])

    // Moving to the very end, by afterId.
    expect((await move(t.sam, c, { afterId: b })).status).toBe(200)
    expect(titlesOf(await view(f, t.alex), f.people.ruth.id).at(-1)).toBe('Gloves')
  })

  it('keeps every position distinct when moves run at the same moment', async () => {
    const f = await mothersDayFixture()
    const t = await tokens(f)
    const ids: string[] = [f.ideas.spaForRuth.id, f.ideas.bookForRuth.id]
    for (const title of ['One', 'Two', 'Three', 'Four']) ids.push((await addIdea(f, t.alex, f.people.ruth.id, title)).json.id)
    const results = await Promise.all(ids.slice(2).map((id, i) => move([t.alex, t.sam, t.walt, t.raj][i], id, { beforeId: ids[0] })))
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200])
    const pos = (Object.values(await positions(f, f.people.ruth.id)) as number[][]).map((p) => p[0])
    expect(new Set(pos).size).toBe(ids.length)

    // Two adding at once also get distinct positions.
    const added = await Promise.all([addIdea(f, t.alex, f.people.ruth.id, 'A'), addIdea(f, t.sam, f.people.ruth.id, 'B')])
    expect(added.map((r) => r.status)).toEqual([201, 201])
    const after = (Object.values(await positions(f, f.people.ruth.id)) as number[][]).map((p) => p[0])
    expect(new Set(after).size).toBe(ids.length + 2)
  })

  it('renumbers a list when a move would leave a gap under 1e-9', async () => {
    const f = await mothersDayFixture()
    const t = await tokens(f)
    const spa = f.ideas.spaForRuth.id
    const book = f.ideas.bookForRuth.id
    const third = (await addIdea(f, t.alex, f.people.ruth.id, 'Third')).json.id
    await sql`update ideas set group_position = 1 where id = ${spa}`
    await sql`update ideas set group_position = ${1 + 1e-10} where id = ${book}`
    expect((await move(t.alex, third, { beforeId: book })).status).toBe(200)
    const rows = await sql`select id, group_position from ideas where occurrence_id = ${f.occurrenceId} and recipient_id = ${f.people.ruth.id} order by group_position`
    expect(rows.map((r) => r.id)).toEqual([spa, third, book])
    expect(rows.map((r) => r.group_position)).toEqual([1, 2, 3])
  })

  it('checks the neighbors of a move', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const scarf = f.ideas.scarfForPriya.id
    const boots = f.ideas.bootsForPriya.id
    // A group mover: a neighbor from another list, an unknown one and the idea itself are all 400.
    for (const body of [
      { afterId: f.ideas.puzzleForRuth.id },
      { beforeId: randomUUID() },
      { beforeId: 'nope' },
      { beforeId: scarf },
      { beforeId: 7 },
      {},
    ]) {
      expect((await move(t.alex, scarf, body)).status).toBe(400)
    }
    expect((await move(t.alex, boots, { beforeId: scarf })).status).toBe(200)

    // A recipient: neighbors that aren't their own ideas look exactly like unknown ones.
    const second = (await addIdea(f, t.priya, f.people.priya.id, 'Second boots')).json.id
    const guess = await move(t.priya, second, { afterId: scarf })
    const unknown = await move(t.priya, second, { afterId: randomUUID() })
    expect(guess.status).toBe(404)
    expect(guess.text).toBe(unknown.text)
    expect(guess.headers).toEqual(unknown.headers)
    expect((await move(t.priya, second, { beforeId: boots })).status).toBe(200)
  })
})

describe('adding ideas', () => {
  it('adds at the end, for the recipient or for someone else, and auto-subscribes the suggester', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const forSomeone = await addIdea(f, t.sam, f.people.ruth.id, 'Slippers')
    expect(forSomeone.status).toBe(201)
    const own = await addIdea(f, t.ruth, f.people.ruth.id, 'Garden gloves')
    expect(own.status).toBe(201)
    const [slippers] = await sql`select * from ideas where id = ${forSomeone.json.id}`
    const [gloves] = await sql`select * from ideas where id = ${own.json.id}`
    const [puzzle] = await sql`select * from ideas where id = ${f.ideas.puzzleForRuth.id}`
    expect(slippers.group_position).toBeGreaterThan(puzzle.group_position)
    expect(slippers.recipient_position).toBeNull()
    expect(gloves.group_position).toBeGreaterThan(slippers.group_position)
    expect(gloves.recipient_position).not.toBeNull()
    expect(slippers.decision).toBe('considering')

    expect(await Subscription.isOn(slippers.id, f.people.sam.id)).toBe(true)
    // Ruth suggested her own idea: she is never subscribed to an idea for herself.
    expect(await Subscription.isOn(gloves.id, f.people.ruth.id)).toBe(false)
    expect(await sql`select 1 from idea_subscriptions where idea_id = ${gloves.id}`).toHaveLength(0)

    const log = await sql`select kind, details, actor_id from activity_log where idea_id = ${slippers.id}`
    expect(log).toEqual([{ kind: 'idea_added', details: { title: 'Slippers' }, actor_id: f.people.sam.id }])
    // The recipient sees her own new idea but not the other.
    const ruth = await view(f, t.ruth)
    expect(ruth.json.wishList.map((i: any) => i.title).sort()).toEqual(['Garden gloves'])
    expect(ruth.text).not.toContain('Slippers')
  })

  it('refuses a recipient who is not on the event, not a recipient, or removed, with one message', async () => {
    const f = await christmasFixture()
    const b = await birthdayFixture()
    const t = await tokens(f)
    const bt = await tokens(b)
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.walt.id}`
    await sql`update event_members set gets_gifts = false where event_id = ${f.eventId} and person_id = ${f.people.mei.id}`
    const attempts = [
      await addIdea(f, t.alex, f.people.walt.id, 'x'),
      await addIdea(f, t.alex, f.people.mei.id, 'x'),
      await addIdea(f, t.alex, b.people.theo.id, 'x'),
      await addIdea(f, t.alex, randomUUID(), 'x'),
      await addIdea(f, t.alex, 'nope', 'x'),
      await addIdea(f, t.alex, undefined as any, 'x'),
      await addIdea(b, bt.theo, b.people.ben.id, 'x'),
    ]
    for (const a of attempts) {
      expect(a.status).toBe(400)
      expect(a.text).toBe(attempts[0].text)
    }
    expect(await sql`select 1 from ideas where occurrence_id = ${f.occurrenceId} and title = 'x'`).toHaveLength(0)
  })

  it('cleans and checks titles', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const ok = await addIdea(f, t.alex, f.people.ruth.id, '  Wool\r\nsocks\t(thick)\u0000 ')
    expect(ok.status).toBe(201)
    const [row] = await sql`select title from ideas where id = ${ok.json.id}`
    expect(row.title).toBe('Wool socks (thick)')
    const longest = await addIdea(f, t.alex, f.people.ruth.id, 'y'.repeat(200))
    expect(longest.status).toBe(201)
    for (const bad of ['', '   ', '\n\t', 'z'.repeat(201), 42, null, undefined]) {
      const r = await addIdea(f, t.alex, f.people.ruth.id, bad)
      expect(r.status, JSON.stringify(bad)).toBe(400)
    }
    const renamed = await call(t.alex, 'PATCH', `/ideas/${ok.json.id}`, { title: ' New\nname ' })
    expect(renamed.status).toBe(200)
    expect((await sql`select title from ideas where id = ${ok.json.id}`)[0].title).toBe('New name')
    expect((await call(t.alex, 'PATCH', `/ideas/${ok.json.id}`, { title: '' })).status).toBe(400)
    expect((await call(t.alex, 'PATCH', `/ideas/${ok.json.id}`, { title: 'q'.repeat(201) })).status).toBe(400)
  })

  it('sets email_subject once, keeps it under 150 characters, and keeps it through a rename', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const made = await addIdea(f, t.alex, f.people.priya.id, 'Wool socks')
    const subject = async (id: string) => (await sql`select email_subject from ideas where id = ${id}`)[0].email_subject
    expect(await subject(made.json.id)).toBe('Gift idea for Priya: Wool socks')
    expect((await call(t.alex, 'PATCH', `/ideas/${made.json.id}`, { title: 'Cashmere socks' })).status).toBe(200)
    expect(await subject(made.json.id)).toBe('Gift idea for Priya: Wool socks')

    const long = await addIdea(f, t.alex, f.people.priya.id, 'x'.repeat(200))
    const longSubject: string = await subject(long.json.id)
    expect(longSubject.length).toBeLessThan(150)
    expect(longSubject.startsWith('Gift idea for Priya: xxx')).toBe(true)
    expect(longSubject.endsWith('…')).toBe(true)
  })
  it('treats a repeated clientToken as the same add: 200 and the same idea, with no second row or log', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const clientToken = randomUUID()
    const body = { recipientId: f.people.ruth.id, title: 'Slippers', clientToken }
    const first = await call(t.sam, 'POST', `/occurrences/${f.occurrenceId}/ideas`, body)
    expect(first.status).toBe(201)
    const again = await call(t.sam, 'POST', `/occurrences/${f.occurrenceId}/ideas`, body)
    expect(again.status).toBe(200)
    expect(again.json.id).toBe(first.json.id)
    expect(await sql`select 1 from ideas where occurrence_id = ${f.occurrenceId} and title = 'Slippers'`).toHaveLength(1)
    expect(await sql`select 1 from activity_log where kind = 'idea_added' and idea_id = ${first.json.id}`).toHaveLength(1)
  })

  it('keeps add tokens per person, ignores a missing one, refuses a malformed one, and survives two at once', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const path = `/occurrences/${f.occurrenceId}/ideas`
    const clientToken = randomUUID()
    const a = await call(t.sam, 'POST', path, { recipientId: f.people.ruth.id, title: 'a', clientToken })
    const b = await call(t.alex, 'POST', path, { recipientId: f.people.ruth.id, title: 'b', clientToken })
    expect([a.status, b.status]).toEqual([201, 201])
    expect(a.json.id).not.toBe(b.json.id)
    expect((await addIdea(f, t.sam, f.people.ruth.id, 'x')).status).toBe(201)
    expect((await addIdea(f, t.sam, f.people.ruth.id, 'x')).status).toBe(201)
    for (const bad of ['nope', 5, '']) {
      expect((await call(t.sam, 'POST', path, { recipientId: f.people.ruth.id, title: 'x', clientToken: bad })).status).toBe(400)
    }

    const racing = randomUUID()
    const both = await Promise.all([
      call(t.sam, 'POST', path, { recipientId: f.people.ruth.id, title: 'r', clientToken: racing }),
      call(t.sam, 'POST', path, { recipientId: f.people.ruth.id, title: 'r', clientToken: racing }),
    ])
    expect(both.map((r) => r.status).sort()).toEqual([200, 201])
    expect(both[0].json.id).toBe(both[1].json.id)
    expect(await sql`select 1 from ideas where client_token = ${racing}`).toHaveLength(1)
  })

  it('does not hand back an idea from another occasion for a reused token', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const [later] = await sql`insert into occurrences (event_id, date) values (${f.eventId}, '2099-12-25') returning id`
    const clientToken = randomUUID()
    const here = await call(t.alex, 'POST', `/occurrences/${f.occurrenceId}/ideas`, { recipientId: f.people.ruth.id, title: 'here', clientToken })
    expect(here.status).toBe(201)
    const there = await call(t.alex, 'POST', `/occurrences/${later.id}/ideas`, { recipientId: f.people.ruth.id, title: 'there', clientToken })
    expect(there.status).toBe(400)
    expect(await sql`select 1 from ideas where title = 'there'`).toHaveLength(0)
  })
})

describe('renaming', () => {
  it('lets the recipient rename their own idea and others rename the rest', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const boots = f.ideas.bootsForPriya.id
    const scarf = f.ideas.scarfForPriya.id
    expect((await call(t.priya, 'PATCH', `/ideas/${boots}`, { title: 'Snow boots' })).status).toBe(200)
    // Someone else can see Priya's own idea but may not rename it.
    const denied = await call(t.alex, 'PATCH', `/ideas/${boots}`, { title: 'Hacked' })
    expect(denied.status).toBe(403)
    expect((await sql`select title from ideas where id = ${boots}`)[0].title).toBe('Snow boots')
    // Priya can't see the scarf, so she gets the standard 404, not a 403.
    expect((await call(t.priya, 'PATCH', `/ideas/${scarf}`, { title: 'x' })).status).toBe(404)
    expect((await call(t.alex, 'PATCH', `/ideas/${scarf}`, { title: 'Green scarf' })).status).toBe(200)
    expect((await sql`select email_subject from ideas where id = ${scarf}`)[0].email_subject).not.toContain('Green')

    const log = await sql`select kind, details from activity_log where idea_id = ${scarf}`
    expect(log).toEqual([{ kind: 'renamed', details: { title: 'Green scarf' } }])
  })
})

describe('live-update signals', () => {
  it('signal only people allowed to see each change', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const sent: SignalMessage[] = []
    setSignalerForTest(async (m) => void sent.push(...m))
    const topic = async (key: 'alex' | 'priya') =>
      `user:${(await sql`select auth_user_id from people where id = ${f.people[key].id}`)[0].auth_user_id}`
    const topics = () => sent.splice(0).map((m) => m.topic)
    const priya = await topic('priya')
    const alex = await topic('alex')

    // A group reorder never reaches the recipient.
    await move(t.alex, f.ideas.scarfForPriya.id, { afterId: f.ideas.bootsForPriya.id })
    let got = topics()
    expect(got).toContain(alex)
    expect(got).not.toContain(priya)
    // A recipient's reorder reaches only the recipient.
    const second = (await addIdea(f, t.priya, f.people.priya.id, 'Second boots')).json.id
    got = topics()
    expect(got).toContain(priya)
    await move(t.priya, second, { beforeId: f.ideas.bootsForPriya.id })
    expect(sent.map((m) => m.topic)).toEqual([priya])
    expect(Object.keys(sent[0].payload).sort()).toEqual(['eventId', 'ideaId'])
    sent.length = 0
    // A new hidden idea doesn't reach her.
    await addIdea(f, t.sam, f.people.priya.id, 'Surprise')
    expect(topics()).not.toContain(priya)
    // Reordering her own list logs nothing.
    expect(await sql`select 1 from activity_log where idea_id = ${second} and kind <> 'idea_added'`).toHaveLength(0)
  })
})

describe('subscriptions', () => {
  it('keeps opt-outs, never subscribes the recipient, and names an audience of current participants', async () => {
    const f = await christmasFixture()
    const scarf = f.ideas.scarfForPriya
    const ids = { alex: f.people.alex.id, sam: f.people.sam.id, priya: f.people.priya.id, dana: f.people.dana.id, zoe: f.people.zoe.id }
    const idea = { id: scarf.id, recipientId: scarf.recipientId, suggestedBy: scarf.suggestedBy }

    await mutate(async (ctx) => {
      await Subscription.off(ctx, scarf.id, ids.alex)
      await Subscription.autoSubscribe(ctx, scarf.id, ids.alex)
      await Subscription.autoSubscribe(ctx, scarf.id, ids.dana)
      await Subscription.on(ctx, scarf.id, ids.priya)
      await Subscription.autoSubscribe(ctx, scarf.id, ids.priya)
    })
    expect(await Subscription.isOn(scarf.id, ids.alex)).toBe(false)
    expect(await Subscription.isOn(scarf.id, ids.dana)).toBe(true)
    expect(await Subscription.isOn(scarf.id, ids.priya)).toBe(false)

    expect((await Subscription.audienceFor(idea, [])).map((p) => p.id).sort()).toEqual([ids.dana, ids.sam].sort())
    expect((await Subscription.audienceFor(idea, [ids.sam])).map((p) => p.id)).toEqual([ids.dana])

    await mutate(async (ctx) => Subscription.on(ctx, scarf.id, ids.alex))
    await sql`update event_members set participates = false where event_id = ${f.eventId} and person_id = ${ids.dana}`
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${ids.sam}`
    expect((await Subscription.audienceFor(idea, [])).map((p) => p.id)).toEqual([ids.alex])
    // Recipient inactive: nobody may hear about it.
    await sql`update event_members set gets_gifts = false where event_id = ${f.eventId} and person_id = ${ids.priya}`
    expect(await Subscription.audienceFor(idea, [])).toEqual([])
  })
})

describe('review fixes', () => {
  // Counts the statements a model call sends.
  const counting = () => {
    const calls: string[] = []
    const db = new Proxy(sql, {
      apply(target, thisArg, args) {
        calls.push(String(args[0]?.[0] ?? '').trim().slice(0, 40))
        return Reflect.apply(target as any, thisArg, args)
      },
    })
    return { db: db as unknown as typeof sql, calls }
  }

  it('costs one statement to resolve a nonexistent, hidden, foreign or visible idea', async () => {
    const f = await christmasFixture()
    const priya = (await Person.get(f.people.priya.id))!
    const outsider = await Person.ensure({ name: 'Out', email: `out-${randomUUID().slice(0, 8)}@example.test` })
    const cases: [typeof priya, string][] = [
      [priya, randomUUID()],
      [priya, f.ideas.scarfForPriya.id],
      [priya, f.ideas.bootsForPriya.id],
      [outsider, f.ideas.puzzleForRuth.id],
    ]
    for (const [who, id] of cases) {
      const { db, calls } = counting()
      await Idea.resolve(who, id, db)
      expect(calls, `${id}`).toHaveLength(1)
    }
  })

  it('returns no event view to a non-member or for a deleted event', async () => {
    const f = await christmasFixture()
    const outsider = await Person.ensure({ name: 'Out', email: `out-${randomUUID().slice(0, 8)}@example.test` })
    const alex = (await Person.get(f.people.alex.id))!
    expect(await Idea.eventView(outsider, f.occurrenceId)).toBeNull()
    expect(await Idea.eventView(alex, randomUUID())).toBeNull()
    expect(await Idea.eventView(alex, f.occurrenceId)).not.toBeNull()
    await sql`update events set deleted_at = now() where id = ${f.eventId}`
    expect(await Idea.eventView(alex, f.occurrenceId)).toBeNull()
  })

  it('never deadlocks when recipient and group moves cross in opposite orders', async () => {
    const f = await mothersDayFixture()
    const t = await tokens(f)
    const ids: string[] = [f.ideas.bookForRuth.id]
    for (const title of ['B', 'C', 'D']) ids.push((await addIdea(f, t.ruth, f.people.ruth.id, title)).json.id)
    // Group order runs one way and the recipient's own order runs the other.
    for (const [i, id] of ids.entries()) {
      await sql`update ideas set group_position = ${10 + i}, recipient_position = ${10 - i} where id = ${id}`
    }
    for (let round = 0; round < 6; round++) {
      const jobs = [
        move(t.ruth, ids[0], { afterId: ids[3] }),
        move(t.alex, ids[3], { beforeId: ids[0] }),
        move(t.ruth, ids[1], { beforeId: ids[2] }),
        move(t.sam, ids[2], { beforeId: ids[1] }),
        addIdea(f, t.ruth, f.people.ruth.id, `E${round}`),
        move(t.walt, ids[1], { afterId: ids[3] }),
      ]
      const results = await Promise.all(jobs)
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 201, 200])
    }
  })

  it('renumbers the recipient list too when a gap closes below 1e-9', async () => {
    const f = await mothersDayFixture()
    const t = await tokens(f)
    const a = f.ideas.bookForRuth.id
    const b = (await addIdea(f, t.ruth, f.people.ruth.id, 'Second')).json.id
    const c = (await addIdea(f, t.ruth, f.people.ruth.id, 'Third')).json.id
    await sql`update ideas set recipient_position = 1 where id = ${a}`
    await sql`update ideas set recipient_position = ${1 + 1e-10} where id = ${b}`
    await sql`update ideas set recipient_position = 5 where id = ${c}`
    expect((await move(t.ruth, c, { beforeId: b })).status).toBe(200)
    const rows = await sql`select id, recipient_position from ideas where id in ${sql([a, b, c])} order by recipient_position`
    expect(rows.map((r) => r.id)).toEqual([a, c, b])
    expect(rows.map((r) => r.recipient_position)).toEqual([1, 2, 3])
  })

  it('counts code points for both title limits and keeps the subject under 150', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    const ok = await addIdea(f, t.alex, f.people.priya.id, '🎁'.repeat(200))
    expect(ok.status).toBe(201)
    expect((await addIdea(f, t.alex, f.people.priya.id, '🎁'.repeat(201))).status).toBe(400)
    expect((await call(t.alex, 'PATCH', `/ideas/${ok.json.id}`, { title: '🎁'.repeat(201) })).status).toBe(400)
    const [row] = await sql`select email_subject from ideas where id = ${ok.json.id}`
    expect([...row.email_subject].length).toBeLessThan(150)
    expect(row.email_subject).not.toMatch(/[\ud800-\udbff]$|^[\udc00-\udfff]/)
    expect(row.email_subject.startsWith('Gift idea for Priya: 🎁')).toBe(true)
  })

  it('keeps the secrecy rule on a past occurrence', async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    await sql`update occurrences set date = '2020-12-25' where id = ${f.occurrenceId}`
    const priya = await view(f, t.priya)
    expect(priya.status).toBe(200)
    expect(priya.text).not.toContain('Wool scarf')
    expect(priya.json.wishList.map((i: any) => i.title)).toEqual(['Waterproof boots'])
    expect(titlesOf(await view(f, t.alex))).toContain('Wool scarf')
    expect((await call(t.priya, 'PATCH', `/ideas/${f.ideas.scarfForPriya.id}`, { title: 'x' })).status).toBe(404)
  })

  it('treats a merged person as the recipient of what was suggested for them', async () => {
    const f = await mothersDayFixture()
    const t = await tokens(f)
    const gran = await Person.createGiftsOnly('Gran')
    await sql`insert into event_members (event_id, person_id, gets_gifts, participates) values (${f.eventId}, ${gran.id}, true, false)`
    const byAlex = (await addIdea(f, t.alex, gran.id, 'Shawl from Alex')).json.id
    const own = (await sql`
      insert into ideas (occurrence_id, recipient_id, suggested_by, title, email_subject, group_position)
      values (${f.occurrenceId}, ${gran.id}, ${gran.id}, 'Gran wants a kettle', 'Gift idea for Gran: kettle', 50)
      returning id`)[0].id
    const sam = (await Person.get(f.people.sam.id))!
    await withTx((tx) => gran.mergeInto(sam, new Date(), tx))
    const v = await view(f, t.sam)
    expect(v.json.wishList.map((i: any) => i.title)).toEqual(['Gran wants a kettle'])
    expect(v.text).not.toContain('Shawl from Alex')
    expect(v.json.wishList[0].id).toBe(own)
    const alex = await view(f, t.alex)
    expect(titlesOf(alex, sam.id).sort()).toEqual(['Gran wants a kettle', 'Shawl from Alex'])
    expect((await call(t.sam, 'PATCH', `/ideas/${byAlex}`, { title: 'x' })).status).toBe(404)
  })

  it("closes a removed recipient's view and hides their ideas from everyone", async () => {
    const f = await christmasFixture()
    const t = await tokens(f)
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.ruth.id}`
    const missing = await call(t.alex, 'GET', `/occurrences/${randomUUID()}/view`)
    const gone = await view(f, t.ruth)
    expect([gone.status, gone.text, gone.headers]).toEqual([missing.status, missing.text, missing.headers])
    const alex = await view(f, t.alex)
    expect(alex.text).not.toContain('Jigsaw puzzle')
    expect(cardOf(alex, f.people.ruth.id)).toBeUndefined()
    expect((await call(t.ruth, 'PATCH', `/ideas/${f.ideas.puzzleForRuth.id}`, { title: 'x' })).status).toBe(404)
    expect((await call(t.alex, 'PATCH', `/ideas/${f.ideas.puzzleForRuth.id}`, { title: 'x' })).status).toBe(404)
  })
})
