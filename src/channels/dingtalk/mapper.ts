import type { Account } from '../../im-core/types.ts'
import type { ChannelAdapter, IdentityResolver, Incoming, Target, InboundStream } from '../../im-core/adapter.ts'
import { allowedAvatarHosts, resolveAvatarUrl, type AvatarProxy } from './avatar.ts'
import type { Connection, StreamKind } from './dws.ts'
export const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {}
export const str = (...values: unknown[]): string => values.find(value => typeof value === 'string' && value.length > 0) as string ?? ''
export const exactId = (value: unknown) => typeof value === 'string' && value.trim() !== '' && value.trim() === value ? value : ''
export const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
export const parse = (value: string): unknown => { try { return JSON.parse(value) } catch { return undefined } }
export const unwrap = (value: unknown) => {
  const row = record(value)
  return row.data && !Array.isArray(row.data) ? record(row.data) : row
}
export function timestamp(...values: unknown[]): number {
  for (const value of values) {
    if (typeof value !== 'string' && typeof value !== 'number' || value === '') continue
    const number = Number(value)
    const text = String(value)
    const time = Number.isFinite(number) ? number < 1e11 ? number * 1000 : number
      : Date.parse(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(text) ? text.replace(' ', 'T') + '+08:00' : text)
    if (Number.isFinite(time) && time > 0 && time < 8.64e15) return time
  }
  return 0
}
const directEvent = 'user_im_message_receive_o2o_all'
const mentionEvent = 'user_im_message_receive_at'

export function incoming(value: unknown, account: Account, scope: StreamKind | (Target & { title: string; receipts?: string[] }),
  mode?: 'verified-mention' | 'display' | 'intake', avatars?: AvatarProxy): Incoming | undefined {
  const row = record(value)
  const realtime = typeof scope === 'string'
  const kind = realtime ? scope === 'all-direct' ? 'dm' : 'group' : scope.kind
  if (realtime && row.type !== (scope === 'all-direct' ? directEvent : mentionEvent)) return
  const type = String(row.conversationType ?? row.chatType ?? row.conversation_type ?? '').toLowerCase()
  const senderType = str(row.senderType, row.sender_type, record(row.sender).type).toLowerCase()
  const accountType = ['bot', 'robot', 'enterprise_bot'].includes(senderType) ? 'bot'
    : ['system', 'service', 'service_account'].includes(senderType) ? 'service' : undefined
  if (accountType && mode !== 'display' && mode !== 'intake') return
  if (kind === 'dm' && ['group', '2'].includes(type) || kind === 'group' && (row.singleChat === true || ['dm', 'direct', 'single', '1'].includes(type))) return
  const sender = record(row.sender)
  const openSender = senderOpenDingTalkId(row)
  const senderId = str(openSender, row.senderOpenId, row.senderId, row.senderUserId, sender.userId)
  const senderUserId = str(row.senderUserId, row.sender_user_id, sender.userId)
  const id = str(row.message_id, row.openMessageId, row.openMsgId, row.messageId)
  const conversationId = str(row.conversation_id, row.openConversationId, row.openconversation_id, row.conversationId, realtime ? undefined : scope.id)
  if (!id || !conversationId || (!senderId && mode !== 'display') || (!realtime && conversationId !== scope.id)) return
  const clientMsgId = str(row.clientMsgId, row.client_msg_id, row.idempotencyKey, row.uuid)
  const matchedReceipt = !realtime && scope.receipts?.includes(id)
  const own = !!openSender && openSender === account.selfOpenDingTalkId
  // Receipts and DWS self flags still suppress outbox echoes and business intake.
  const outbound = own || matchedReceipt || row.isSelfLoop === true || row.is_self_loop === true || row.isSelf === true ||
    row.isSender === true || row.fromSelf === true || row.from_self === true || senderId === account.selfOpenDingTalkId || senderId === account.userId || senderUserId === account.userId
  if (!realtime && mode !== 'display' && kind === 'dm' && !outbound && !clientMsgId && (scope.peerId ? senderId !== scope.peerId
    : !account.selfOpenDingTalkId && !senderUserId)) return
  const body = record(row.content)
  const nestedBody = typeof row.content === 'string' ? record(parse(row.content)) : body
  const mentionedIds = [row.atOpenDingTalkIds, row.atOpendingtalkIds, row.at_open_dingtalk_ids, row.atUserIds, row.at_users,
    row.atUsers, nestedBody.atOpenDingTalkIds, nestedBody.atOpendingtalkIds, nestedBody.atUserIds,
    row.atUsersInfo, row.atUserList].flatMap(list)
    .map(person => typeof person === 'string' ? person : str(record(person).openDingTalkId, record(person).userId))
  const mentioned = kind === 'group' && (realtime || mode === 'verified-mention' || row.isAtMe === true || row.atMe === true || row.is_at_me === true ||
    mentionedIds.includes(account.userId) || (!!account.selfOpenDingTalkId && mentionedIds.includes(account.selfOpenDingTalkId)))
  // Echoes reach receipt reconciliation. Group intake requires positive proof of a personal mention.
  if (mode !== 'display' && kind === 'group' && !mentioned && !outbound && !clientMsgId) return
  const at = timestamp(row.create_time, row.createTime, row.createdAt, row.event_time, row.timestamp, row.time, row.sendTime)
  if (!at) return
  const name = str(row.sender, row.senderNick, row.senderName, sender.name, sender.nick, senderId)
  const title = kind === 'dm' ? str(!realtime && scope.title !== scope.id ? scope.title : undefined, name)
    : str(row.conversationTitle, row.conversation_title, row.conversationName, row.chatName, realtime ? undefined : scope.title, conversationId)
  const quoted = record(row.quoted_message ?? row.quotedMessage)
  const replyTo = str(quoted.message_id, quoted.messageId, quoted.openMessageId, row.referenceOpenMessageId, row.replyTo)
  const quotedBody = record(quoted.content)
  const quotedText = str(quotedBody.text, quotedBody.content, quoted.text, typeof quoted.content === 'string' ? quoted.content : undefined)
  const quotedSender = str(quoted.sender, quoted.senderNick, quoted.senderName, record(quoted.sender).name)
  const replyQuote = replyTo && quotedText ? { sender: quotedSender, text: quotedText.slice(0, 400) } : undefined
  const threadId = str(row.threadId, row.thread_id, row.openConvThreadId)
  const senderAvatarUrl = avatars?.register(account.profile, resolveAvatarUrl(str(row.senderAvatarUrl, row.senderAvatar, row.senderAvatarMediaId, sender.avatarUrl, sender.avatar, sender.avatarMediaId)))
  const readState = row.readState
  const peerId = kind === 'dm' ? realtime ? (!outbound && account.selfOpenDingTalkId ? openSender : undefined) : scope.peerId : undefined
  return {
    conversation: { id: conversationId, kind, title, ...(peerId ? { peerId } : {}) },
    message: { id, conversation: conversationId, sender: name, senderId, at, own, mentioned,
      ...(openSender ? { senderOpenDingTalkId: openSender } : {}), ...(senderAvatarUrl ? { senderAvatarUrl } : {}),
      ...(readState === 'sending' || readState === 'sent' || readState === 'read' || readState === 'failed' ? { readState } : {}),
      ...(row.messageAiSendFlag === true ? { aiSent: true } : {}),
      text: str(body.text, body.content, row.text, typeof row.content === 'string' ? row.content : undefined), ...(replyTo ? { replyTo } : {}),
      ...(replyQuote ? { replyQuote } : {}),
      ...(threadId ? { threadId } : {}), ...(clientMsgId ? { clientMsgId } : {}) },
    raw: value, ...(accountType ? { accountType } : {}), ...(outbound ? { outbound: true } : {}),
  }
}

export function senderOpenDingTalkId(value: unknown): string {
  const row = record(value)
  const sender = record(row.sender)
  const values = [row.sender_open_dingtalk_id, row.senderOpenDingTalkId, row.senderOpenDingtalkId,
    sender.openDingTalkId, sender.openDingtalkId].map(exactId).filter(Boolean)
  return values.length && values.every(id => id === values[0]) ? values[0]! : ''
}

export const identity: IdentityResolver = {
  self: account => account.selfOpenDingTalkId,
  sender: message => message.senderOpenDingTalkId,
  fromRaw: senderOpenDingTalkId,
  senderField: '$.senderOpenDingTalkId',
  withoutIdentity: account => ({ ...account, selfOpenDingTalkId: undefined, avatarUrl: undefined }),
  provenance: senderOpenDingTalkId => ({ senderOpenDingTalkId }),
}

export async function openStreams(connection: Connection, account: Account, signal: AbortSignal, hooks: InboundStream) {
  const ready = new Set<StreamKind>()
  await Promise.allSettled((['all-direct', 'at-me'] as const).map(kind =>
    connection.stream(account, kind, signal, () => {
      if (signal.aborted || ready.has(kind)) return
      ready.add(kind)
      if (ready.size === 2) hooks.ready()
    }, raw => {
      const item = incoming(raw, account, kind, 'intake', connection.avatars)
      if (item) hooks.event(item)
    }, hooks.lost).finally(hooks.lost)))
}

/** Augment the transport in place so methods keep their receiver and optional reads remain lazy. */
export function asAdapter(connection: Connection): ChannelAdapter {
  return Object.assign(connection, { channelId: 'dingtalk', allowedAvatarHosts, identity,
    openStreams: openStreams.bind(null, connection) })
}
