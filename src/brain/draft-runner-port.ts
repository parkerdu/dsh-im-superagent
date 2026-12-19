/** Pure port decoupling the IM Brain from host-specific DSH Session orchestration. */

export type DraftConversationKind = 'dm' | 'direct' | 'group'

export interface DraftImage {
  messageId: string
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  data: Uint8Array
}

export interface DraftRunRequest {
  images?: DraftImage[]
  scope?: { account: string; conversation: string }
  draftId: string
  revision: number
  channel: string
  conversationTitle: string
  conversationKind: DraftConversationKind
  at: number
  promptInput: Record<string, unknown>
  memory: string
  skills: { id: string; name: string; description: string; load: () => string }[]
  workerSessionId?: string
  onSessionBound?: (sessionId: string) => void
}

export interface DraftRunResult {
  raw: unknown
  workerSessionId: string
  invokedSkills: string[]
}

export interface DraftSessionRunner {
  runDraft(req: DraftRunRequest, signal: AbortSignal): Promise<DraftRunResult>
}
