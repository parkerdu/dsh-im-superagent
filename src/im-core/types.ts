import type { MemorySnapshot, JobView, ProjectionIssue } from '../brain/memory-port.ts'
export type { MemorySnapshot, JobView, ProjectionIssue, JobKind } from '../brain/memory-port.ts'
export interface Account {
  profile: string
  userId: string
  name: string
  org: string
  avatarUrl?: string
}

export interface ChannelStatus {
  loggedIn: boolean
  connectionState: 'connected' | 'reconnecting' | 'disconnected'
  account?: Account
  lastEventAt?: number
  historySkipped?: { conversation: string; reason: string }[]
  historyIncomplete?: boolean
  directoryState?: 'loading' | 'ready' | 'failed'
  reason?: 'disabled' | 'signed_out' | 'cli_unavailable' | 'catchup_failed'
}

export interface Conversation {
  id: string
  kind: 'dm' | 'group'
  title: string
  peerId?: string
  pinned: boolean
  muted?: boolean
  members?: number
  avatarUrl?: string
  memberAvatars?: string[]
  org?: string
  groupTag?: string
  unreadCount: number
  pendingDraftCount: number
  hasMentionMe: boolean
  updatedAt: number
  preview: string
  previewAt?: number
}
export interface ChatMessage {
  id: string
  conversation: string
  at: number
  sender: string
  senderId: string
  senderAvatarUrl?: string
  readState?: 'sending' | 'sent' | 'read' | 'failed'
  text: string
  own: boolean
  mentioned: boolean
  displayOnly?: true
  replyTo?: string
  replyQuote?: { sender: string; text: string }
  media?: Record<string, string>
  threadId?: string
  clientMsgId?: string
  draftId?: string
  edited?: boolean
  aiSent?: true
}

export type DraftState = 'generating' | 'pending_review' | 'stale_pending' | 'sending' | 'send_failed'
  | 'delivery_unknown' | 'sent' | 'regenerating' | 'generation_failed' | 'dismissed' | 'blocked_for_review' | 'replied_externally' | 'ask_owner' | 'no_reply' | 'deferred'

export interface Draft {
  id: string
  conversation: string
  replyTo: string
  revision: number
  state: DraftState
  text: string
  originalText: string
  submittedText?: string
  staleNewMsgCount: number
  at: number
  memory?: { version: number; sources: string[]; sourceIds: string[] }
  ownerClue?: string
  gateIssues?: string[]
  invokedSkills?: string[]
  autoReleased?: boolean
  retryAt?: number
  jobId?: string
  workerSessionId?: string
  draftError?: string
}
export interface MemoryView extends MemorySnapshot {
  projections: ProjectionIssue[]
  baseDir: string
  jobs: JobView[]
}
export interface ChatPage {
  profile: string
  conversation: string
  messages: ChatMessage[]
  drafts: Draft[]
  earlierCursor: number | null
  manualSends: { clientMsgId: string; state: SendState }[]
}
export type SendState = 'sending' | 'sent' | 'send_failed' | 'delivery_unknown'
export interface SendResult { state: SendState }
export interface RevisionInput { profile: string; revision: number }
export interface SendInput extends RevisionInput { text?: string; forceSendIfStale?: boolean }
export interface ManualInput { profile: string; text: string; clientMsgId: string; replyToMsgId?: string }
