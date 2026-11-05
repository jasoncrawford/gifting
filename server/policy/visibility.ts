// The secrecy policy. Pure functions: every route, email and signal asks here.
// They decide from the idea and the viewer only. Whether the viewer is a current
// participant of the event is checked by callers.

export type IdeaFacts = { recipientId: string; suggestedBy: string; recipientActive: boolean }
export type IdeaAccess = 'group' | 'own' | 'none'
export type ChangeKind =
  | 'idea_added'
  | 'comment_added'
  | 'comment_changed'
  | 'decided'
  | 'group_reordered'
  | 'recipient_reordered'
  | 'renamed'
  | 'withdrawn'
  | 'deleted'
  | 'members_changed'
  | 'event_changed'

export function isOwnIdea(idea: IdeaFacts): boolean {
  return idea.suggestedBy === idea.recipientId
}

export function ideaAccess(viewerId: string, idea: IdeaFacts): IdeaAccess {
  if (!idea.recipientActive) return 'none'
  if (viewerId !== idea.recipientId) return 'group'
  return isOwnIdea(idea) ? 'own' : 'none'
}

export function canSeeComment(viewerId: string, idea: IdeaFacts, authorId: string): boolean {
  const access = ideaAccess(viewerId, idea)
  if (access === 'group') return true
  // The recipient sees only their own notes on their own idea.
  return access === 'own' && authorId === idea.recipientId
}

export function canComment(viewerId: string, idea: IdeaFacts): boolean {
  return ideaAccess(viewerId, idea) !== 'none'
}

// The recipient has nothing to subscribe to, even on their own idea.
export function canSubscribe(viewerId: string, idea: IdeaFacts): boolean {
  return ideaAccess(viewerId, idea) === 'group'
}

export function canDecide(viewerId: string, idea: IdeaFacts): boolean {
  return ideaAccess(viewerId, idea) === 'group'
}

export function canReorderGroup(viewerId: string, recipientId: string): boolean {
  return viewerId !== recipientId
}

export function canTag(
  authorId: string,
  tagged: { id: string; participates: boolean },
  idea: IdeaFacts,
): boolean {
  if (!canComment(authorId, idea)) return false
  if (!tagged.participates) return false
  if (tagged.id === authorId) return false
  // The recipient can never see the thread, so they can never be tagged in it.
  return tagged.id !== idea.recipientId
}

export function canRename(viewerId: string, idea: IdeaFacts): boolean {
  const access = ideaAccess(viewerId, idea)
  if (access === 'own') return true
  return access === 'group' && !isOwnIdea(idea)
}

export function canWithdraw(viewerId: string, idea: IdeaFacts): boolean {
  return ideaAccess(viewerId, idea) === 'own'
}

export function canDelete(viewerId: string, idea: IdeaFacts, eventCreatorId: string): boolean {
  const access = ideaAccess(viewerId, idea)
  if (access === 'own') return true
  if (access !== 'group' || isOwnIdea(idea)) return false
  return viewerId === idea.suggestedBy || viewerId === eventCreatorId
}

export function signalsRecipient(
  kind: ChangeKind,
  idea: IdeaFacts | null,
  actorId: string,
): 'all' | 'not_recipient' | 'recipient_only' {
  switch (kind) {
    case 'recipient_reordered':
      return 'recipient_only'
    case 'members_changed':
    case 'event_changed':
      return 'all'
    case 'group_reordered':
    case 'decided':
      return 'not_recipient'
    case 'idea_added':
    case 'renamed':
    case 'withdrawn':
    case 'deleted':
      return idea !== null && isOwnIdea(idea) ? 'all' : 'not_recipient'
    case 'comment_added':
    case 'comment_changed':
      // Only the recipient's own notes on their own idea are visible to them.
      return idea !== null && isOwnIdea(idea) && actorId === idea.recipientId
        ? 'all'
        : 'not_recipient'
  }
}
