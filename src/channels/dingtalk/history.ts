import { z } from 'zod'
import { cleanToken, extractMediaRefs, imageMarkers, type MediaProxy } from '../../im-core/media-proxy.ts'
import { messageContent } from './message-content.ts'
import { list, record, str } from './mapper.ts'

const id = z.string().refine(cleanToken)
const keyword = z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,79}$/u)
const limit = z.number().int().min(1).max(30).optional()
const conversationId = id.optional()
export const historySchema = z.discriminatedUnion('command', [
  z.strictObject({ command: z.literal('dws chat +chat-list'), limit }),
  z.strictObject({ command: z.literal('dws chat search'), query: keyword, limit }),
  z.strictObject({ command: z.literal('dws chat message list'), conversationId, limit,
    time: z.string().regex(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/).optional() }),
  z.strictObject({ command: z.literal('dws chat message search'), conversationId, query: keyword, limit }),
  z.strictObject({ command: z.literal('dws chat message list-by-ids'), messageId: id }),
  z.strictObject({ command: z.literal('dws chat message download-media'), messageId: id, conversationId,
    index: z.number().int().min(0).max(7).optional() }),
])
export type HistoryInput = z.infer<typeof historySchema>
type Scope = { account: string; conversation: string }
type Query = (args: string[], signal: AbortSignal) => Promise<Record<string, unknown>>

/** No shell, raw arguments, output paths, profiles or alternate endpoints from the caller. */
export async function readHistory(query: Query, media: MediaProxy, scope: Scope, input: HistoryInput, signal: AbortSignal) {
  const req = historySchema.parse(input)
  const conversation = 'conversationId' in req && req.conversationId || scope.conversation
  const count = 'limit' in req && req.limit || 15
  const run = (...args: string[]) => query(['--profile', scope.account, 'chat', ...args, '-f', 'json'], signal)
  if (req.command === 'dws chat +chat-list' || req.command === 'dws chat search') {
    const result = req.command === 'dws chat +chat-list'
      ? await run('+chat-list', '--types', 'group,p2p', '--limit', String(count))
      : await run('search', '--query', req.query, '--limit', String(count))
    return { chats: list(result.chats ?? result.groups ?? record(result.result).list ?? result.result).slice(0, count).map(record)
      .map(row => ({ conversationId: str(row.openConversationId, row.conversationId), title: str(row.name, row.title).slice(0, 120) })) }
  }
  const result = req.command === 'dws chat message list'
    ? await run('message', 'list', '--conversation-id', conversation, '--limit', String(count), ...(req.time ? ['--time', req.time] : []))
    : req.command === 'dws chat message search'
      ? await run('message', 'search', '--conversation-id', conversation, '--query', req.query, '--limit', String(count))
      : await run('message', 'list-by-ids', '--msg-ids', req.messageId)
  const rows = list(result.messages ?? record(result.result).messages ?? result.result).map(record)
  const messages = rows.slice(0, count).map(row => ({
    messageId: str(row.openMessageId, row.messageId), conversationId: str(row.openConversationId, row.conversationId, conversation),
    sender: str(row.sender, row.senderName).slice(0, 80), time: str(row.createTime), text: messageContent(row),
  }))
  if (req.command === 'dws chat message download-media') {
    const item = messages.find(m => m.messageId === req.messageId && m.conversationId === conversation)
    const resourceId = item && extractMediaRefs(item.text).mediaIds[req.index ?? 0]
    const bitmap = resourceId && await media.fetch({ profile: scope.account, conversation, messageId: req.messageId, resourceId }, signal)
    if (!bitmap) throw new Error('History image unavailable')
    return { bitmap }
  }
  return { messages: messages.map(m => ({ ...m, text: imageMarkers(m.text).slice(0, 800) })) }
}
