import type { DraftImage } from './draft-runner-port.ts'
import type { CorrectionRequest, CorrectionResult } from './memory/correction-router.ts'
import type { MemoryContext, MemoryInput } from './memory-port.ts'

export type SourceResult =
  | { kind: 'reply'; text: string; citedUrls: string[]; memoryVersion: number; sources: string[]; sourceIds?: string[]; invokedSkills?: string[]; workerSessionId?: string }
  | { kind: 'no_reply'; reason: string; workerSessionId?: string }
  | { kind: 'ask_owner'; question: string; missingClues: string[]; workerSessionId?: string }
  | { kind: 'defer'; retryAfterMs: number; reason: string; workerSessionId?: string }
  | { kind: 'failed'; userMessage: string; retryable: boolean; workerSessionId?: string }

export interface InboundMessageEvent {
  id: string
  scope: MemoryContext
  conversationTitle?: string
  loadImages?: (signal: AbortSignal) => Promise<DraftImage[] | undefined>
  source?: MemoryInput['source']
  context: MemoryInput['conversationContext']
  kind?: 'dm' | 'group'
  correctionFeedback?: string
  originalDraft?: string
  revision?: number
  at?: number
  workerSessionId?: string
  onSessionBound?: (sessionId: string) => void
}

export interface BrainPort {
  submitInbound(event: InboundMessageEvent, signal: AbortSignal): Promise<SourceResult>
  redraftWithClue(draftId: string, ownerClue: string, signal: AbortSignal): Promise<SourceResult>
  redraftWithCorrection(req: CorrectionRequest, signal: AbortSignal): Promise<{ routing: CorrectionResult; result: SourceResult }>
  health(): { ready: boolean; activeWorkers: number }
}
