import type { MemoryCenter } from './memory/center.ts'

export type JobKind = 'correction' | 'edited' | 'observation' | 'approved' | 'dismissed' | 'self_sent'
export interface JobView {
  id: string
  kind: JobKind
  state: 'queued' | 'running' | 'committed' | 'failed' | 'blocked'
  at: number
  version?: number
}
export interface MemorySnapshot {
  version: number
  memoryMd: string
  peopleMd: string
  notes: { path: string; content: string }[]
  sourceIds: string[]
}
export interface ProjectionIssue {
  id: string
  path: string
  error: 'foreign' | 'permission' | 'write'
}
export const priority: Record<JobKind, number> = { self_sent: 5, edited: 5, correction: 4, dismissed: 3, approved: 2, observation: 1 }
export type Generate = (task: 'draft' | JobKind, input: unknown, signal: AbortSignal) => Promise<unknown>
type ContextMessage = { id: string; at: number; sender: string; senderId: string; text: string; own: boolean; replyTo?: string }
export interface MemoryContext {
  account: string
  conversation: string
  participants: string[]
}
export interface MemoryInput extends MemoryContext {
  kind: JobKind
  source?: ContextMessage & { quote?: ContextMessage }
  sourceId: string
  sourceAt: number
  revision: number
  peerInfo: { id: string; name: string; kind: 'dm' | 'group' }
  conversationContext: ContextMessage[]
  originalDraft?: string
  correctionFeedback?: string
  editedText?: string
  sentId?: string
  reason?: string
  conversationTitle?: string
}
/** The extraction is journaled and needs a filesystem repair before it can commit. */
export class ProjectionBlocked extends Error {}

/** Public operations only. The ledger, filesystem access and model driver never cross this boundary. */
export type BrainMemoryPort = Pick<MemoryCenter,
  | 'action' | 'startMaintenance' | 'stopMaintenance'
  | 'bindAccount' | 'accountId' | 'exists' | 'close' | 'recover' | 'blockedCount' | 'apply' | 'version'
  | 'snapshot' | 'projections' | 'retryProjection' | 'root'
  | 'readAccount' | 'readSoul' | 'saveSoul' | 'proposeSoul' | 'confirmSoulProposal'
  | 'hardGuards' | 'listHardGuards'
  | 'listEntries' | 'remember' | 'replaceEntry' | 'forgetEntry'
  | 'listTopics' | 'readTopic' | 'writeTopic' | 'deleteTopic'
  | 'submitCorrection' | 'organize' | 'listSnapshots' | 'rollback'
  | 'composePrompt' | 'previewInjection' | 'migrate' | 'rollbackMigration'
  | 'steward' | 'skills' | 'channel'>
