export * from '../im-core/types.ts'
export type { ChannelStatus as DingTalkStatus } from '../im-core/types.ts'

// Legacy JSON fields are understood only by this protocol's identity resolver.
declare module '../im-core/types.ts' {
  interface Account { selfOpenDingTalkId?: string }
  interface ChatMessage { senderOpenDingTalkId?: string }
}
