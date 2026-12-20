import { afterEach, describe, expect, it } from 'vitest'
import type { EventView, GroupIdea, PersonRef } from '../../src/lib/events.js'
import type { IdeaPage } from '../../src/lib/idea.js'
import { choosing, decided, sent, withPendingChoice, withPendingChoices } from '../../src/lib/pendingDecisions.js'

const alex: PersonRef = { id: 'alex', name: 'Alex', shortName: 'Alex', photoUrl: null }
const sam: PersonRef = { id: 'sam', name: 'Sam', shortName: 'Sam', photoUrl: null }

const idea = (id: string, over: Partial<GroupIdea> = {}): GroupIdea => ({
  id,
  title: id,
  recipientId: 'priya',
  suggestedBy: 'sam',
  isOwn: false,
  commentCount: 0,
  firstComment: null,
  decision: 'considering',
  givers: [],
  withdrawn: false,
  sunk: false,
  canDelete: true,
  canRename: true,
  ...over,
})

const view = (ideas: GroupIdea[]): EventView => ({
  wishList: null,
  recipients: [{ person: { id: 'priya', name: 'Priya', shortName: 'Priya', photoUrl: null }, ideas }],
})
const shown = (v: EventView) => v.recipients[0].ideas.map((i) => `${i.id}:${i.decision}${i.sunk ? ' (sunk)' : ''}`)

afterEach(() => {
  for (const id of ['scarf', 'boots', 'candle']) sent(id)
})

describe('decided', () => {
  it('shows the choice, with givers only for a yes, and sinks a no or a withdrawn idea', () => {
    expect(decided(idea('a'), { decision: 'yes', givers: [alex] })).toMatchObject({ decision: 'yes', givers: [alex], sunk: false })
    expect(decided(idea('a', { givers: [alex] }), { decision: 'no', givers: [alex] })).toMatchObject({ decision: 'no', givers: [], sunk: true })
    expect(decided(idea('a', { withdrawn: true }), { decision: 'yes', givers: [] })).toMatchObject({ sunk: true })
  })
})

describe('withPendingChoices', () => {
  it('leaves a list alone when nothing is on its way', () => {
    const v = view([idea('scarf'), idea('boots')])
    expect(withPendingChoices(v)).toBe(v)
  })

  it('shows a choice still on its way over the older answer, sinking a no below the rest', () => {
    choosing('scarf', { decision: 'no', givers: [] })
    choosing('boots', { decision: 'yes', givers: [sam] })
    const v = withPendingChoices(view([idea('scarf', { decision: 'yes', givers: [alex] }), idea('boots'), idea('candle', { decision: 'no', sunk: true })]))
    expect(shown(v)).toEqual(['boots:yes', 'scarf:no (sunk)', 'candle:no (sunk)'])
    expect(v.recipients[0].ideas[0].givers).toEqual([sam])
  })

  it('keeps the latest of several choices, and lets go once they have all been answered', () => {
    choosing('scarf', { decision: 'yes', givers: [] })
    choosing('scarf', { decision: 'no', givers: [] })
    expect(shown(withPendingChoices(view([idea('scarf')])))).toEqual(['scarf:no (sunk)'])
    sent('scarf')
    expect(shown(withPendingChoices(view([idea('scarf', { decision: 'yes' })])))).toEqual(['scarf:yes'])
  })
})

describe('withPendingChoice', () => {
  const context = { eventId: 'e', eventTitle: 'Christmas', occurrenceId: 'o', recipient: alex, suggestedBy: sam }

  it('shows a choice on its way on the idea page', () => {
    choosing('scarf', { decision: 'yes', givers: [sam] })
    const page: IdeaPage = { access: 'group', idea: idea('scarf'), context }
    expect(withPendingChoice(page)).toMatchObject({ idea: { decision: 'yes', givers: [sam] } })
  })

  it("leaves the recipient's own idea alone", () => {
    choosing('scarf', { decision: 'yes', givers: [] })
    const page: IdeaPage = { access: 'own', idea: { id: 'scarf', title: 'Scarf', withdrawn: false }, context }
    expect(withPendingChoice(page)).toBe(page)
  })
})
