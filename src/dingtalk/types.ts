export interface Account {
  profile: string
  userId: string
  name: string
  org: string
  selfOpenDingTalkId?: string
  avatarUrl?: string
}

export interface DingTalkStatus {
  loggedIn: boolean
  connectionState: 'connected' | 'reconnecting' | 'disconnected'
  account?: Account
  lastEventAt?: number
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
  senderOpenDingTalkId?: string
  senderAvatarUrl?: string
  readState?: 'sending' | 'sent' | 'read' | 'failed'
  text: string
  own: boolean
  mentioned: boolean
  displayOnly?: true
  replyTo?: string
  threadId?: string
  clientMsgId?: string
  draftId?: string
  edited?: boolean
  aiSent?: true
}

export type DraftState = 'generating' | 'pending_review' | 'stale_pending' | 'sending' | 'send_failed'
  | 'delivery_unknown' | 'sent' | 'regenerating' | 'generation_failed' | 'dismissed'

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
  jobId?: string
}
export type JobKind = 'correction' | 'edited' | 'observation'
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
