import type { Account, ChatMessage, Conversation } from './types.ts'
import type { AvatarProxy } from './avatar-proxy.ts'
import type { MediaProxy } from './media-proxy.ts'
export type Delivery = { state: 'delivered'; id: string } | { state: 'failed' | 'unknown'; id?: string }
export type Target = Pick<Conversation, 'id' | 'kind' | 'peerId'>
export interface HistoryTarget extends Target { title: string; threads: string[]; receipts?: string[] }
export type Visuals = Pick<Conversation, 'avatarUrl' | 'memberAvatars' | 'org' | 'groupTag'>
export interface DirectoryEntry extends Target, Visuals { title: string; updatedAt: number }
export type Details = Omit<Visuals, 'org'> & Pick<Conversation, 'title' | 'members' | 'muted'> & { org?: string | null }
export interface Incoming {
  conversation: Pick<Conversation, 'id' | 'kind' | 'title' | 'peerId'>
  message: ChatMessage
  raw: unknown
  accountType?: 'bot' | 'service'
  outbound?: true
}

export interface IdentityResolver {
  self(account: Account): string | undefined
  sender(message: ChatMessage): string | undefined
  fromRaw(raw: unknown): string
  senderField: string
  withoutIdentity(account: Account): Account
  provenance(id?: string): Partial<ChatMessage>
}
export interface InboundStream {
  ready(): void
  event(item: Incoming): void
  lost(): void
}
export interface AvatarDirectory {
  people: { open: Record<string, string>; user: Record<string, string>; nick: Record<string, string> }
  groups: Record<string, string[]>
}
export interface ChannelAdapter {
  readonly channelId: string
  readonly allowedAvatarHosts: readonly string[]
  readonly identity: IdentityResolver
  openStreams(account: Account, signal: AbortSignal, hooks: InboundStream): Promise<void>
  historySkipped?: { conversation: string; reason: string }[]
  account(): Promise<{ account?: Account; loggedIn: boolean }>
  catchUp(account: Account, targets: HistoryTarget[], from: number, until: number, signal: AbortSignal, event: (item: Incoming) => void): Promise<void>
  directory(account: Account, signal: AbortSignal): Promise<DirectoryEntry[]>
  avatarDirectory?(account: Account, signal: AbortSignal, preferredGroups?: string[]): Promise<AvatarDirectory>
  recentMessages(account: Account, target: Target & { title: string }, signal: AbortSignal, options?: { preview?: true; candidate?: (id: string) => void }): Promise<ChatMessage[]>
  preview?(account: Account, target: Target & { title: string }, signal: AbortSignal): Promise<ChatMessage[]>
  describe?(account: Account, target: Target, signal: AbortSignal): Promise<Details>
  avatars?: AvatarProxy
  media?: MediaProxy
  createGroup?(account: Account, name: string, members: string[]): Promise<string>
  send(account: Account, target: Target, text: string, key: string, replyTo?: string): Promise<Delivery>
}
