import { describe, expect, it } from 'vitest'
import {
  canComment,
  canDecide,
  canDelete,
  canRename,
  canReorderGroup,
  canSeeComment,
  canSubscribe,
  canTag,
  canWithdraw,
  ideaAccess,
  signalsRecipient,
  type ChangeKind,
  type IdeaFacts,
} from '../../server/policy/visibility.js'

const R = 'recipient'
const O = 'other'
const O2 = 'other2'

const others: IdeaFacts = { recipientId: R, suggestedBy: O, recipientActive: true }
const ownIdea: IdeaFacts = { recipientId: R, suggestedBy: R, recipientActive: true }
const inactiveOthers: IdeaFacts = { ...others, recipientActive: false }
const inactiveOwn: IdeaFacts = { ...ownIdea, recipientActive: false }

describe('ideaAccess', () => {
  it.each([
    ['O on other-suggested idea', O, others, 'group'],
    ['O on own idea', O, ownIdea, 'group'],
    ['R on other-suggested idea', R, others, 'none'],
    ['R on own idea', R, ownIdea, 'own'],
    ['O when recipient inactive (other-suggested)', O, inactiveOthers, 'none'],
    ['O when recipient inactive (own)', O, inactiveOwn, 'none'],
    ['R when recipient inactive (own)', R, inactiveOwn, 'none'],
    ['R when recipient inactive (other-suggested)', R, inactiveOthers, 'none'],
  ] as const)('%s', (_n, viewer, idea, expected) => {
    expect(ideaAccess(viewer, idea)).toBe(expected)
  })
})

describe('canSeeComment', () => {
  it.each([
    ['O sees O2 comment, other-suggested', O, others, O2, true],
    ['O sees O2 comment, own idea', O, ownIdea, O2, true],
    ['O sees R comment, own idea', O, ownIdea, R, true],
    ['O sees R comment, other-suggested', O, others, R, true],
    ['R sees R note, own idea', R, ownIdea, R, true],
    ['R sees O comment, own idea', R, ownIdea, O, false],
    ['R sees O comment, other-suggested', R, others, O, false],
    ['R sees R-authored comment, other-suggested', R, others, R, false],
    ['O sees comment, recipient inactive', O, inactiveOthers, O2, false],
    ['O sees comment, recipient inactive (own)', O, inactiveOwn, O2, false],
    ['R sees note, recipient inactive', R, inactiveOwn, R, false],
  ] as const)('%s', (_n, viewer, idea, author, expected) => {
    expect(canSeeComment(viewer, idea, author)).toBe(expected)
  })
})

describe('canComment', () => {
  it.each([
    ['O, other-suggested', O, others, true],
    ['O, own idea', O, ownIdea, true],
    ['R, other-suggested', R, others, false],
    ['R, own idea (note)', R, ownIdea, true],
    ['O, recipient inactive', O, inactiveOthers, false],
    ['O, recipient inactive (own)', O, inactiveOwn, false],
    ['R, recipient inactive (own)', R, inactiveOwn, false],
  ] as const)('%s', (_n, viewer, idea, expected) => {
    expect(canComment(viewer, idea)).toBe(expected)
  })
})

describe('canDecide', () => {
  it.each([
    ['O, other-suggested', O, others, true],
    ['O, own idea', O, ownIdea, true],
    ['R, other-suggested', R, others, false],
    ['R, own idea', R, ownIdea, false],
    ['O, recipient inactive', O, inactiveOthers, false],
    ['O, recipient inactive (own)', O, inactiveOwn, false],
  ] as const)('%s', (_n, viewer, idea, expected) => {
    expect(canDecide(viewer, idea)).toBe(expected)
  })
})

describe('canSubscribe', () => {
  it.each([
    ['O, other-suggested', O, others, true],
    ['O, own idea', O, ownIdea, true],
    ['R, other-suggested', R, others, false],
    ['R, own idea', R, ownIdea, false],
    ['O, recipient inactive', O, inactiveOthers, false],
    ['O, recipient inactive (own)', O, inactiveOwn, false],
  ] as const)('%s', (_n, viewer, idea, expected) => {
    expect(canSubscribe(viewer, idea)).toBe(expected)
  })
})

describe('canReorderGroup', () => {
  it('is true for anyone but the recipient', () => {
    expect(canReorderGroup(O, R)).toBe(true)
    expect(canReorderGroup(R, R)).toBe(false)
  })
})

describe('canRename', () => {
  it.each([
    ['R, other-suggested', R, others, false],
    ['R, own idea', R, ownIdea, true],
    ['O, other-suggested', O, others, true],
    ['O, own idea', O, ownIdea, false],
    ['O, recipient inactive', O, inactiveOthers, false],
    ['R, recipient inactive (own)', R, inactiveOwn, false],
  ] as const)('%s', (_n, viewer, idea, expected) => {
    expect(canRename(viewer, idea)).toBe(expected)
  })
})

describe('canWithdraw', () => {
  it.each([
    ['R, other-suggested', R, others, false],
    ['O, other-suggested', O, others, false],
    ['R, own idea', R, ownIdea, true],
    ['O, own idea', O, ownIdea, false],
    ['R, recipient inactive (own)', R, inactiveOwn, false],
  ] as const)('%s', (_n, viewer, idea, expected) => {
    expect(canWithdraw(viewer, idea)).toBe(expected)
  })
})

describe('canDelete', () => {
  const creator = 'creator'
  it.each([
    ['R, own idea', R, ownIdea, creator, true],
    ['R, other-suggested', R, others, creator, false],
    ['R, other-suggested, R is event creator', R, others, R, false],
    ['suggester O, other-suggested', O, others, creator, true],
    ['event creator, other-suggested', creator, others, creator, true],
    ['unrelated O2, other-suggested', O2, others, creator, false],
    ['event creator O, own idea', O, ownIdea, O, false],
    ['event creator, own idea', creator, ownIdea, creator, false],
    ['suggester O, recipient inactive', O, inactiveOthers, creator, false],
    ['event creator, recipient inactive', creator, inactiveOthers, creator, false],
    ['R, recipient inactive (own)', R, inactiveOwn, creator, false],
  ] as const)('%s', (_n, viewer, idea, eventCreator, expected) => {
    expect(canDelete(viewer, idea, eventCreator)).toBe(expected)
  })
})

describe('canTag', () => {
  const p = (id: string, participates = true) => ({ id, participates })
  it.each([
    ['O tags participating O2, other-suggested', O, p(O2), others, true],
    ['O tags participating O2, own idea', O, p(O2), ownIdea, true],
    ['O tags R, other-suggested', O, p(R), others, false],
    ['O tags R, own idea', O, p(R), ownIdea, false],
    ['O tags non-participant', O, p(O2, false), others, false],
    ['O tags self', O, p(O), others, false],
    ['R tags participating O on own idea', R, p(O), ownIdea, true],
    ['R tags self on own idea', R, p(R), ownIdea, false],
    ['R tags non-participant on own idea', R, p(O, false), ownIdea, false],
    ['R tags on other-suggested idea', R, p(O), others, false],
    ['O tags O2, recipient inactive', O, p(O2), inactiveOthers, false],
    ['R tags O, recipient inactive (own)', R, p(O), inactiveOwn, false],
  ] as const)('%s', (_n, author, tagged, idea, expected) => {
    expect(canTag(author, tagged, idea)).toBe(expected)
  })
})

describe('signalsRecipient', () => {
  const ideaScoped: ChangeKind[] = [
    'idea_added', 'comment_added', 'comment_changed', 'decided', 'renamed', 'withdrawn', 'deleted',
  ]
  it.each([
    // other-suggested idea
    ['idea_added', others, O, 'not_recipient'],
    ['comment_added', others, O, 'not_recipient'],
    ['comment_changed', others, O, 'not_recipient'],
    ['decided', others, O, 'not_recipient'],
    ['renamed', others, O, 'not_recipient'],
    ['deleted', others, O, 'not_recipient'],
    ['withdrawn', others, O, 'not_recipient'],
    // own idea
    ['idea_added', ownIdea, R, 'all'],
    ['comment_added', ownIdea, R, 'all'],
    ['comment_changed', ownIdea, R, 'all'],
    ['comment_added', ownIdea, O, 'not_recipient'],
    ['comment_changed', ownIdea, O, 'not_recipient'],
    ['decided', ownIdea, O, 'not_recipient'],
    ['decided', ownIdea, R, 'not_recipient'],
    ['renamed', ownIdea, R, 'all'],
    ['withdrawn', ownIdea, R, 'all'],
    ['deleted', ownIdea, R, 'all'],
    // not idea-scoped
    ['group_reordered', null, O, 'not_recipient'],
    ['group_reordered', others, O, 'not_recipient'],
    ['recipient_reordered', null, R, 'recipient_only'],
    ['members_changed', null, O, 'all'],
    ['event_changed', null, O, 'all'],
  ] as const)('%s, actor %s', (kind, idea, actor, expected) => {
    expect(signalsRecipient(kind, idea, actor)).toBe(expected)
  })

  it.each(ideaScoped)('%s with a null idea defaults to not_recipient', (kind) => {
    expect(signalsRecipient(kind, null, O)).toBe('not_recipient')
  })
})
