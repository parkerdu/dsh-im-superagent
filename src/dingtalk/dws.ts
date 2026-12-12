import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { AvatarProxy } from './avatar.ts'
import type { Account, ChatMessage, Conversation } from './types.ts'

export type StreamKind = 'all-direct' | 'at-me'
export type Delivery = { state: 'delivered'; id: string } | { state: 'failed' | 'unknown'; id?: string }
type Target = Pick<Conversation, 'id' | 'kind' | 'peerId'>
export interface HistoryTarget extends Target { title: string; threads: string[]; receipts?: string[] }
type Visuals = Pick<Conversation, 'avatarUrl' | 'memberAvatars' | 'org' | 'groupTag'>
export interface DirectoryEntry extends Target, Visuals { title: string; updatedAt: number }
type Details = Omit<Visuals, 'org'> & Pick<Conversation, 'title' | 'members' | 'muted'> & { org?: string | null }
export interface Incoming {
  conversation: Pick<Conversation, 'id' | 'kind' | 'title' | 'peerId'>
  message: ChatMessage
  raw: unknown
  outbound?: true
}
export interface Connection {
  account(): Promise<{ account?: Account; loggedIn: boolean }>
  stream(account: Account, kind: StreamKind, signal: AbortSignal, ready: () => void, event: (value: unknown) => void, lost?: () => void): Promise<void>
  catchUp(account: Account, targets: HistoryTarget[], from: number, until: number, signal: AbortSignal, event: (item: Incoming) => void): Promise<void>
  directory(account: Account, signal: AbortSignal): Promise<DirectoryEntry[]>
  recentMessages(account: Account, target: Target & { title: string }, signal: AbortSignal, options?: { preview?: true; candidate?: (id: string) => void }): Promise<ChatMessage[]>
  preview?(account: Account, target: Target & { title: string }, signal: AbortSignal): Promise<ChatMessage[]>
  describe?(account: Account, target: Target, signal: AbortSignal): Promise<Details>
  avatars?: AvatarProxy
  send(account: Account, target: Target, text: string, key: string, replyTo?: string): Promise<Delivery>
}

function processFor(cli: string, args: string[], cwd: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const child = spawn(cli, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let error: Error | undefined
  let force: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    child.stdin.destroy()
    child.kill('SIGTERM')
    force = setTimeout(() => child.kill('SIGKILL'), 2000)
    force.unref()
  }
  child.stdin.on('error', () => { /* The exit and receipt decide delivery when the child closes its input. */ })
  child.on('error', cause => { error = cause })
  const done = new Promise<{ code: number | null; error?: Error }>(resolve => child.once('close', code => {
    clearTimeout(force)
    signal.removeEventListener('abort', stop)
    resolve({ code, error })
  }))
  signal.addEventListener('abort', stop, { once: true })
  return { child, done, stop }
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {}
const str = (...values: unknown[]): string => values.find(value => typeof value === 'string' && value.length > 0) as string ?? ''
const exactId = (value: unknown) => typeof value === 'string' && value.trim() !== '' && value.trim() === value ? value : ''
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const iso = (time: number) => new Date(time).toISOString()
const seconds = (time: number) => iso(Math.floor(time / 1000) * 1000).replace('.000Z', 'Z')
const parse = (value: string): unknown => { try { return JSON.parse(value) } catch { return undefined } }
const unwrap = (value: unknown) => {
  const row = record(value)
  return row.data && !Array.isArray(row.data) ? record(row.data) : row
}
function timestamp(...values: unknown[]): number {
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

const profileSchema = z.string().regex(/^[^:\s,]+:[^:\s,]+$/)
const profiles = z.object({ currentProfile: profileSchema.optional(), profiles: z.array(z.object({
  profile: profileSchema.optional(), corpId: z.string().optional(), userId: z.string(), userName: z.string().optional(),
  corpName: z.string().optional(), isCurrent: z.boolean().optional(),
})) })

const directEvent = 'user_im_message_receive_o2o_all'
const mentionEvent = 'user_im_message_receive_at'

export function incoming(value: unknown, account: Account, scope: StreamKind | (Target & { title: string; receipts?: string[] }),
  mode?: 'verified-mention' | 'display', avatars?: AvatarProxy): Incoming | undefined {
  const row = record(value)
  const realtime = typeof scope === 'string'
  const kind = realtime ? scope === 'all-direct' ? 'dm' : 'group' : scope.kind
  if (realtime && row.type !== (scope === 'all-direct' ? directEvent : mentionEvent)) return
  const type = String(row.conversationType ?? row.chatType ?? row.conversation_type ?? '').toLowerCase()
  const senderType = str(row.senderType, row.sender_type, record(row.sender).type).toLowerCase()
  if (mode !== 'display' && ['bot', 'robot', 'system'].includes(senderType)) return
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
    row.isSender === true || senderId === account.selfOpenDingTalkId || senderId === account.userId || senderUserId === account.userId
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
  const threadId = str(row.threadId, row.thread_id, row.openConvThreadId)
  const senderAvatarUrl = avatars?.register(account.profile, str(row.senderAvatarUrl, row.senderAvatar, sender.avatarUrl, sender.avatar))
  const readState = row.readState
  const peerId = kind === 'dm' ? realtime ? (!outbound && account.selfOpenDingTalkId ? openSender : undefined) : scope.peerId : undefined
  return {
    conversation: { id: conversationId, kind, title, ...(peerId ? { peerId } : {}) },
    message: { id, conversation: conversationId, sender: name, senderId, at, own, mentioned,
      ...(openSender ? { senderOpenDingTalkId: openSender } : {}), ...(senderAvatarUrl ? { senderAvatarUrl } : {}),
      ...(readState === 'sending' || readState === 'sent' || readState === 'read' || readState === 'failed' ? { readState } : {}),
      ...(row.messageAiSendFlag === true ? { aiSent: true } : {}),
      text: str(body.text, body.content, row.text, typeof row.content === 'string' ? row.content : undefined), ...(replyTo ? { replyTo } : {}),
      ...(threadId ? { threadId } : {}), ...(clientMsgId ? { clientMsgId } : {}) },
    raw: value, ...(outbound ? { outbound: true } : {}),
  }
}

export function senderOpenDingTalkId(value: unknown): string {
  const row = record(value)
  const sender = record(row.sender)
  const values = [row.sender_open_dingtalk_id, row.senderOpenDingTalkId, row.senderOpenDingtalkId,
    sender.openDingTalkId, sender.openDingtalkId].map(exactId).filter(Boolean)
  return values.length && values.every(id => id === values[0]) ? values[0]! : ''
}

/** Runs the DWS read, event stream, and explicitly requested personal send contracts. */
export class Dws implements Connection {
  readonly avatars: AvatarProxy

  constructor(private readonly cli: string, private readonly cwd: string, private readonly signal: AbortSignal, private readonly selected?: string) {
    this.avatars = new AvatarProxy(signal)
  }

  private async run(args: string[], signal = this.signal, body?: string) {
    const timed = AbortSignal.any([signal, AbortSignal.timeout(65_000)])
    const { child, done, stop } = processFor(this.cli, args, this.cwd, timed)
    const chunks: Buffer[] = [], errors: Buffer[] = []
    let bytes = 0, errorBytes = 0, truncated = false
    child.stdout.on('data', (part: Buffer) => {
      bytes += part.length
      if (bytes <= 32 * 1024 * 1024) chunks.push(part)
      else if (!truncated) { truncated = true; stop() }
    })
    child.stderr.on('data', (part: Buffer) => {
      if ((errorBytes += part.length) <= 64 * 1024) errors.push(part)
    })
    child.stdin.end(body)
    const result = await done
    return { ...result, value: parse(Buffer.concat(chunks).toString()), diagnostic: parse(Buffer.concat(errors).toString()), truncated }
  }
  private async query(args: string[], signal?: AbortSignal) {
    const result = await this.run(args, signal)
    const envelope = record(result.value)
    if (result.error || result.truncated || result.code !== 0 || !result.value || envelope.ok === false ||
      envelope.success === false || envelope.status === 'error') throw new Error('dws read failed')
    return unwrap(result.value)
  }

  async account() {
    const requested = this.selected?.trim()
    const exact = requested ? profileSchema.parse(requested) : undefined
    const rows = profiles.parse(await this.query([...(exact ? ['--profile', exact] : []), 'profile', 'list', '-f', 'json']))
    const id = (row: typeof rows.profiles[number]) => row.profile ?? (row.corpId ? `${row.corpId}:${row.userId}` : '')
    const active = rows.profiles.find(item => item.isCurrent)
    const profile = exact ?? rows.currentProfile ?? (active ? id(active) : undefined)
    const matches = rows.profiles.filter(row => id(row) === profile)
    const selected = matches[0]
    if (!selected || matches.length !== 1 || !profile) return { loggedIn: false }
    const [corpId, userId] = profile.split(':')
    if (selected.userId !== userId || selected.corpId && selected.corpId !== corpId) return { loggedIn: false }
    const auth = await this.query(['--profile', profile, 'auth', 'status', '--readonly', '-f', 'json'])
    const authUser = str(auth.user_id, auth.userId)
    const authCorp = str(auth.corp_id, auth.corpId)
    if (authUser && authUser !== userId || authCorp && authCorp !== corpId) return { loggedIn: false }
    const loggedIn = auth.authenticated === true && (auth.token_valid !== false || auth.refresh_token_valid === true)
    const self = loggedIn ? await this.self(profile, corpId!, userId!) : undefined
    const selfOpenDingTalkId = exactId(self?.openDingTalkId)
    const avatarUrl = this.avatars.register(profile, str(self?.avatarUrl, self?.avatar))
    const account: Account = { profile, userId: userId!, name: str(selected.userName, self?.orgUserName, userId),
      org: str(self?.orgName, selected.corpName), ...(selfOpenDingTalkId ? { selfOpenDingTalkId } : {}), ...(avatarUrl ? { avatarUrl } : {}) }
    return { account, loggedIn }
  }

  private async self(profile: string, corpId: string, userId: string) {
    try {
      const result = await this.query(['--profile', profile, 'contact', 'user', 'get-self', '-f', 'json'],
        AbortSignal.any([this.signal, AbortSignal.timeout(8000)]))
      const matches = list(result.result).map(value => record(record(value).orgEmployeeModel))
        .filter(row => row.corpId === corpId && row.userId === userId)
      if (matches.length === 1) return matches[0]
    } catch { /* Business intake retains its separate echo guards without a verified identity. */ }
  }

  async stream(account: Account, kind: StreamKind, signal: AbortSignal, ready: () => void, event: (value: unknown) => void, lost?: () => void) {
    // This shortcut always emits flattened NDJSON. Keep its stdin open until shutdown so EOF cannot terminate the consumer.
    const { child, done, stop } = processFor(this.cli, ['--profile', account.profile, 'event', '+listen-im', '--kind', kind, '-f', 'ndjson'], this.cwd, signal)
    if (lost) {
      child.once('exit', lost)
      child.once('error', lost)
    }
    const out = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const err = createInterface({ input: child.stderr, crlfDelay: Infinity })
    const startup = setTimeout(stop, 45_000)
    let prepared = false
    const buffered: unknown[] = []
    out.on('line', line => {
      const row = line.length <= 2 * 1024 * 1024 ? parse(line) : undefined
      if (!row) return
      if (prepared) event(row)
      else if (buffered.length < 256) buffered.push(row)
      else stop()
    })
    err.on('line', line => {
      if (prepared || !/^\[event\] ready(?:\s|$)/.test(line)) return
      prepared = true
      clearTimeout(startup)
      ready()
      for (const row of buffered.splice(0)) event(row)
    })
    try { await done } finally { clearTimeout(startup); out.close(); err.close() }
  }

  async catchUp(account: Account, targets: HistoryTarget[], from: number, until: number, signal: AbortSignal, emit: (item: Incoming) => void) {
    const failures: unknown[] = []
    const query = (args: string[]) => this.query(['--profile', account.profile, 'chat', ...args, '-f', 'json'], signal)
    // The CLI excludes the upper boundary. Keep the local window inclusive at millisecond precision.
    const end = iso(until + 1)
    const route = new Map(targets.map(target => [target.id, target]))
    const mentions = new Map<string, Set<string>>()
    const admitted = (value: unknown, target: HistoryTarget, threadId?: string) => {
      const row = record(value)
      const id = str(row.messageId, row.openMessageId, row.openMsgId, row.message_id)
      const item = incoming(threadId ? { ...row, threadId } : value, account, target, mentions.get(target.id)?.has(id) ? 'verified-mention' : undefined, this.avatars)
      if (item && item.message.at >= from && item.message.at <= until) emit(item)
    }
    // The CLI's projected history omits mention targets. Its targeted mention
    // read proves scope even when the projected message has no mention fields.
    try {
      const result = await query(['message', 'list-mentions', '--start', iso(from), '--end', end, '--page-all'])
      const data = record(result.result ?? result)
      if (Array.isArray(data.conversationMessagesList)) {
        for (const group of list(data.conversationMessagesList)) {
          const row = record(group)
          const id = str(row.openConversationId, row.conversationId)
          if (!id || (row.singleChat !== false && route.get(id)?.kind !== 'group')) continue
          const target = route.get(id) ?? { id, kind: 'group' as const, title: str(row.title, row.conversationName, id), threads: [] }
          route.set(id, target)
          const ids = new Set<string>()
          mentions.set(id, ids)
          for (const value of list(row.messages)) {
            const message = record(value)
            const key = str(message.openMessageId, message.messageId, message.openMsgId)
            if (!key) continue
            ids.add(key)
            const thread = str(message.threadId, message.openConvThreadId)
            if (thread && !target.threads.includes(thread)) target.threads.push(thread)
            admitted(value, target)
          }
        }
      }
      if (!Array.isArray(data.conversationMessagesList) || result.complete === false || data.hasMore === true) throw new Error('dws mention history incomplete')
    } catch (error) { failures.push(error) }
    // Discover active direct conversations, including a new peer encountered during the gap.
    try {
      const result = await query(['+recent-conversations', '--start', seconds(from), '--end', seconds(until + 1000), '--total-timeout', '55'])
      for (const value of list(result.conversations)) {
        const row = record(value)
        const id = str(row.conversationId, row.openConversationId)
        if (!id || row.type !== 'direct' || route.has(id)) continue
        route.set(id, { id, kind: 'dm', title: str(row.name, id), peerId: str(row.peerOpenDingTalkId, row.openDingTalkId) || undefined, threads: [] })
      }
      if (result.complete === false) throw new Error('dws conversation discovery incomplete')
    } catch (error) { failures.push(error) }
    for (const target of route.values()) {
      if (signal.aborted) break
      const seen = new Set(target.threads)
      try {
        const flags = target.kind === 'dm' && !target.peerId ? ['--conversation-id', target.id] : targetFlags(target)
        const history = await query(['+chat-messages', ...flags, '--start', iso(from), '--end', end,
          '--order', 'asc', '--page-all', '--limit', '100', '--no-reactions'])
        for (const value of list(history.messages ?? history.items)) {
          const thread = record(value)
          const threadId = str(thread.threadId, thread.openConvThreadId)
          if (threadId && target.kind === 'group') seen.add(threadId)
          admitted(value, target)
        }
        if (history.complete === false || history.hasMore === true || list(history.failures).length) throw new Error('dws history incomplete')
      } catch (error) { failures.push(error) }
      for (const thread of seen) {
        if (target.kind !== 'group' || signal.aborted) break
        try {
          let token = ''
          const visited = new Set<string>()
          for (let page = 0; ; page++) {
            if (page === 100) throw new Error('dws thread history exceeded page budget')
            const replies = await query(['+thread-replies', '--group', target.id, '--thread-id', thread,
              ...(token ? ['--page-token', token] : ['--time', end]), '--limit', '100', '--no-reactions'])
            const rows = list(replies.replies ?? replies.messages ?? replies.items)
            for (const value of rows) admitted(value, target, thread)
            if (list(replies.failures).length || replies.paginationKnown === false) throw new Error('dws thread history incomplete')
            if (replies.hasMore !== true) {
              if (replies.complete === false) throw new Error('dws thread history incomplete')
              break
            }
            const next = record(replies.nextPage)
            const cursor = next.nextCursor
            if (typeof cursor !== 'string' && typeof cursor !== 'number') throw new Error('dws thread cursor missing')
            if (timestamp(cursor) < from) break
            token = String(cursor)
            if (visited.has(token)) throw new Error('dws thread cursor repeated')
            visited.add(token)
          }
        } catch (error) { failures.push(error) }
      }
    }
    if (failures.length && !signal.aborted) throw new Error('dws catch-up incomplete')
  }

  async directory(account: Account, signal: AbortSignal) {
    const entries = new Map<string, DirectoryEntry>()
    const limit = 30
    // DWS follows the server cursor or its own bounded max-window strategy
    // when a full first page has no trustworthy continuation token.
    const result = await this.query(['--profile', account.profile, 'chat', '+chat-list', '--types', 'group,p2p',
      '--page-size', '15', '--page-all', '--page-limit', '2', '--sort', 'active_time', '-f', 'json'], signal)
    if (!Array.isArray(result.chats) || list(result.failures).length ||
      (result.partial === true && result.truncatedByPageLimit !== true)) throw new Error('dws conversation directory unavailable')
    for (const value of result.chats) {
      if (entries.size >= limit) break
      const row = record(value)
      const id = str(row.openConversationId, row.conversationId)
      const kind = row.conversationType === 'group' ? 'group' : row.conversationType === 'direct' ? 'dm' : undefined
      if (!id || !kind || entries.has(id)) continue
      // The directory's owner field is not the direct peer. Only use an explicit peer ID.
      const peerId = kind === 'dm' ? str(row.peerOpenDingTalkId, row.peerOpenDingtalkId).trim() : ''
      entries.set(id, { id, kind, title: str(row.name, row.title, id), ...this.visuals(account, kind, row),
        updatedAt: timestamp(row.lastMsgCreateAt, row.createAt), ...(peerId ? { peerId } : {}) })
    }
    return [...entries.values()]
  }

  private visuals(account: Account, kind: Conversation['kind'], row: Record<string, unknown>): Visuals {
    const avatarUrl = this.avatars.register(account.profile, str(row.avatarUrl, row.avatar, row.iconUrl, row.icon))
    const memberAvatars = kind === 'group' ? [...new Set(list(row.memberAvatars).slice(0, 12).flatMap(value => {
      const avatar = this.avatars.register(account.profile, typeof value === 'string' ? value : str(record(value).avatarUrl, record(value).avatar))
      return avatar ? [avatar] : []
    }))].slice(0, 4) : []
    const groupTag = kind === 'group' ? str(row.groupTag) : ''
    return { ...(avatarUrl ? { avatarUrl } : {}), ...(memberAvatars.length ? { memberAvatars } : {}), ...(groupTag ? { groupTag } : {}) }
  }

  preview(account: Account, target: Target & { title: string }, signal: AbortSignal) {
    return this.recentMessages(account, target, signal, { preview: true })
  }

  async recentMessages(account: Account, target: Target & { title: string }, signal: AbortSignal,
    options?: { preview?: true; candidate?: (id: string) => void }) {
    const limit = options?.preview ? 1 : 30
    // The shortcut flattens staff IDs and Open DingTalk IDs into senderId. The atomic history preserves provenance.
    const args = options?.preview ? ['+chat-messages', '--no-reactions'] : ['message', 'list']
    const result = await this.query(['--profile', account.profile, 'chat', ...args, '--conversation-id', target.id,
      '--limit', String(limit), '-f', 'json'], signal)
    if (!Array.isArray(result.messages) || list(result.failures).length ||
      (result.partial === true && result.hasMore !== true)) throw new Error('dws recent messages unavailable')
    const rows = result.messages.slice(0, limit)
    const messages = rows.flatMap(value => {
      const message = incoming(value, account, target, 'display', this.avatars)?.message
      return message ? [message] : []
    })
    if (options?.candidate && target.kind === 'dm' && account.selfOpenDingTalkId && result.messages.length <= limit && messages.length === rows.length) {
      const valid = rows.every(value => {
        const row = record(value)
        const ids = [row.openConversationId, row.conversationId, row.conversation_id, row.openconversation_id]
        return (row.openConversationId === target.id || row.conversationId === target.id) &&
          ids.every(id => id === undefined || id === target.id)
      })
      if (valid && messages.every(message => message.senderOpenDingTalkId)) {
        const peers = [...new Set(messages.map(message => message.senderOpenDingTalkId).filter(id => id !== account.selfOpenDingTalkId))]
        if (peers.length === 1) options.candidate(peers[0]!)
      }
    }
    return messages
  }

  async describe(account: Account, target: Target, signal: AbortSignal): Promise<Details> {
    const output = await this.query(['--profile', account.profile, 'chat', '+conversation-info', ...targetFlags(target), '-f', 'json'], signal)
    const row = record(record(output.result).conversationInfo)
    if (row.openConversationId !== target.id || row.singleChat !== (target.kind === 'dm')) throw new Error('dws returned a different conversation')
    const count = row.memberCount ?? row.totalMemberCount ?? row.memberSize
    const members = count === undefined ? NaN : Number(count)
    const muted = row.muted ?? row.doNotDisturb ?? row.isMuted
    const peer = record(row.peer)
    const [corpId] = account.profile.split(':')
    if (target.kind === 'dm' && exactId(peer.openDingTalkId) && peer.openDingTalkId !== target.peerId) {
      throw new Error('dws returned a different peer')
    }
    // Require the response to bind the same organization's employee to the verified peer.
    const org = exactId(target.peerId) && peer.openDingTalkId === target.peerId && peer.corpId === corpId && exactId(peer.userId)
      ? str(str(peer.orgName).trim(), account.org.trim()) : ''
    return { title: str(row.title, row.conversationName, row.name, target.id), ...this.visuals(account, target.kind, row),
      ...(target.kind === 'dm' ? { org: org || null } : {}), ...(Number.isSafeInteger(members) && members >= 0 ? { members } : {}),
      ...(typeof muted === 'boolean' ? { muted } : {}) }
  }

  async send(account: Account, target: Target, text: string, key: string, replyTo?: string): Promise<Delivery> {
    if (replyTo !== undefined && !replyTo.trim()) return { state: 'failed' }
    if (!replyTo && !(target.kind === 'group' ? target.id : target.peerId)?.trim()) return { state: 'failed' }
    const flags = replyTo ? [...(target.kind === 'group' ? targetFlags(target) : []), '--message-id', replyTo, '--content', '-']
      : [...targetFlags(target), '--msg-type', 'text', '--text', '-']
    const args = ['--profile', account.profile, 'chat', replyTo ? '+messages-reply' : '+messages-send', '--as', 'user',
      ...flags, '--body-stdin', '--ai-tag=false', '--idempotency-key', key, '--wait-delivery', '-f', 'json', '--yes']
    const result = await this.run(args, this.signal, text)
    const receipt = unwrap(result.value)
    const failure = record(record(result.diagnostic ?? result.value).error)
    const details = record(failure.details)
    const status = str(receipt.deliveryStatus, details.deliveryStatus).toLowerCase()
    const id = str(receipt.openMessageId, receipt.messageId, details.openMessageId)
    if (result.code === 0 && status === 'delivered' && id && (!receipt.idempotencyKey || receipt.idempotencyKey === key)) return { state: 'delivered', id }
    // An exit code or timeout is ambiguous once the subprocess could have performed the write.
    if (status === 'failed' || status === 'rejected' || ((failure.execution_started === false || failure.executionStarted === false) && status !== 'unknown') || result.error) return { state: 'failed' }
    return { state: 'unknown', ...(id ? { id } : {}) }
  }
}

const targetFlags = (target: Target) => target.kind === 'group' ? ['--group', target.id] : ['--open-dingtalk-id', target.peerId ?? '']
