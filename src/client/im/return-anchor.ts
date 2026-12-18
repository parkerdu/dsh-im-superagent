/** One-shot in-memory return anchor so navigating from a draft card to its DSH Session and back restores the exact conversation and draft. */

export interface DraftTraceReturn {
  profile: string
  conversationId: string
  draftId: string
}

let pendingConversation: DraftTraceReturn | undefined
let pendingDraftHighlight: DraftTraceReturn | undefined

export function rememberDraftTraceReturn(profile: string, conversationId: string, draftId: string): void {
  const target = { profile, conversationId, draftId }
  pendingConversation = target
  pendingDraftHighlight = target
}

export function peekConversationTraceReturn(profile: string): DraftTraceReturn | undefined {
  return pendingConversation?.profile === profile ? pendingConversation : undefined
}

export function consumeConversationTraceReturn(profile: string): DraftTraceReturn | undefined {
  if (pendingConversation?.profile !== profile) return undefined
  const target = pendingConversation
  pendingConversation = undefined
  return target
}

export function consumeDraftTraceReturn(profile: string, conversationId: string): string | undefined {
  if (!pendingDraftHighlight) return undefined
  if (pendingDraftHighlight.profile !== profile || pendingDraftHighlight.conversationId !== conversationId) return undefined
  const id = pendingDraftHighlight.draftId
  pendingDraftHighlight = undefined
  return id
}

export function clearDingtalkReturnState(): void {
  pendingConversation = undefined
  pendingDraftHighlight = undefined
}
