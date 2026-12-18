/** Pure port decoupling the IM Brain from host-specific DSH Session orchestration. */

export type DraftConversationKind = 'dm' | 'direct' | 'group'

export interface DraftRunRequest {
  draftId: string
  revision: number
  channel: string
  conversationTitle: string
  conversationKind: DraftConversationKind
  at: number
  promptInput: Record<string, unknown>
  availableSkills: string
  readMemory: (part: 'soul' | 'memory' | 'topic', topic?: string) => string
  readSkill: (skillId: string) => string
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
