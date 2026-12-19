import { readHistory, type HistoryInput } from './history.ts'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { AvatarProxy, resolveAvatarUrl } from './avatar.ts'
import { fetchAvatarDirectory } from './avatar-sync.ts'
import { downloadDwsMedia } from './media.ts'
import { MediaProxy } from '../../im-core/media-proxy.ts'
import type { Account, ChatMessage, Conversation } from '../../im-core/types.ts'
import { incoming, record, str, exactId, list, parse, unwrap, timestamp } from './mapper.ts'
import { recoverPeer } from './peer-recovery.ts'
import type { AvatarDirectory, Delivery, Target, DirectoryEntry, Details, HistoryTarget, Incoming, Visuals } from '../../im-core/adapter.ts'
export type { Delivery, DirectoryEntry, HistoryTarget, Incoming } from '../../im-core/adapter.ts'
export { incoming, senderOpenDingTalkId } from './mapper.ts'
export type StreamKind = 'all-direct' | 'at-me'
export interface Connection {
  account(): Promise<{ account?: Account; loggedIn: boolean }>
  stream(account: Account, kind: StreamKind, signal: AbortSignal, ready: () => void, event: (value: unknown) => void, lost?: () => void): Promise<void>
  catchUp(account: Account, targets: HistoryTarget[], from: number, until: number, signal: AbortSignal, event: (item: Incoming) => void): Promise<void>
  directory(account: Account, signal: AbortSignal): Promise<DirectoryEntry[]>
  avatarDirectory?(account: Account, signal: AbortSignal, preferredGroups?: string[]): Promise<AvatarDirectory>
  recentMessages(account: Account, target: Target & { title: string }, signal: AbortSignal, options?: { preview?: true; candidate?: (id: string) => void }): Promise<ChatMessage[]>
  preview?(account: Account, target: Target & { title: string }, signal: AbortSignal): Promise<ChatMessage[]>
  describe?(account: Account, target: Target, signal: AbortSignal): Promise<Details>
  historySkipped?: { conversation: string; reason: string }[]
  avatars?: AvatarProxy
  media?: MediaProxy
  createGroup?(account: Account, name: string, members: string[]): Promise<string>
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

const iso = (time: number) => new Date(time).toISOString()
const seconds = (time: number) => iso(Math.floor(time / 1000) * 1000).replace('.000Z', 'Z')
const profileSchema = z.string().regex(/^[^:\s,]+:[^:\s,]+$/)
const profiles = z.object({ currentProfile: profileSchema.optional(), profiles: z.array(z.object({
  profile: profileSchema.optional(), corpId: z.string().optional(), userId: z.string(), userName: z.string().optional(),
  corpName: z.string().optional(), isCurrent: z.boolean().optional(),
})) })

/** Runs the DWS read, event stream, and explicitly requested personal send contracts. */
export class Dws implements Connection {
  readonly historySkipped: { conversation: string; reason: string }[] = []
  readonly avatars: AvatarProxy
  readonly media: MediaProxy

  constructor(private readonly cli: string, private readonly cwd: string, private readonly signal: AbortSignal, private readonly selected?: string) {
    this.avatars = new AvatarProxy(signal, undefined, undefined, {
      maxImage: 2 * 1024 * 1024, cacheDir: join(cwd, 'avatar-cache'), allowBenchFakeIp: true,
    })
    this.media = new MediaProxy(signal, (target, abort) => downloadDwsMedia(this.cli, target, abort))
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
    return { ...result, value: parse(Buffer.concat(chunks).toString()), diagnostic: parse(Buffer.concat(errors).toString()),
      truncated, aborted: timed.aborted, diagnosticTruncated: errorBytes > 64 * 1024 }
  }
  private async query(args: string[], signal?: AbortSignal) {
    const result = await this.run(args, signal)
    const envelope = record(result.value)
    if (args[3] === '+chat-messages' && !result.truncated && !result.diagnosticTruncated && !result.aborted && !result.error && result.code !== null &&
      !signal?.aborted && (result.code !== 0 || envelope.ok === false || envelope.success === false || envelope.status === 'error')) {
      const denial = historyDenial(result.diagnostic ?? envelope)
      if (denial) throw denial
    }
    if (result.error || result.aborted || result.truncated || result.code !== 0 || !result.value || envelope.error || envelope.ok === false ||
      envelope.success === false || envelope.status === 'error') throw new Error('dws read failed')
    return unwrap(result.value)
  }

  readHistory(scope: { account: string; conversation: string }, input: HistoryInput, signal: AbortSignal) {
    return readHistory(this.query.bind(this), this.media, scope, input, AbortSignal.any([this.signal, signal, AbortSignal.timeout(20_000)]))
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
    const avatarUrl = this.avatars.register(profile, resolveAvatarUrl(str(self?.avatarUrl, self?.avatar, self?.avatarMediaId)))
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
    this.historySkipped.length = 0
    const failures: unknown[] = []
    const query = (args: string[]) => this.query(['--profile', account.profile, 'chat', ...args, '-f', 'json'], signal)
    // The CLI excludes the upper boundary. Keep the local window inclusive at millisecond precision.
    const end = iso(until + 1)
    const route = new Map(targets.map(target => [target.id, target]))
    const hasOrg = new Set<string>()
    const systemPeers = new Set<string>()
    const mentions = new Map<string, Set<string>>()
    const admitted = (value: unknown, target: HistoryTarget, threadId?: string) => {
      const row = record(value)
      const id = str(row.messageId, row.openMessageId, row.openMsgId, row.message_id)
      const item = incoming(threadId ? { ...row, threadId } : value, account, target, mentions.get(target.id)?.has(id) ? 'verified-mention' : 'intake', this.avatars)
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
        if (!id) continue
        // Organization evidence on any row vetoes even an explicit system-account denial.
        if (hasOrganization(row)) hasOrg.add(id)
        if (row.type !== 'direct') continue
        if (systemAccount(row)) systemPeers.add(id)
        if (route.has(id)) continue
        route.set(id, { id, kind: 'dm', title: str(row.name, id), peerId: str(row.peerOpenDingTalkId, row.openDingTalkId) || undefined, threads: [] })
      }
      if (!Array.isArray(result.conversations) || result.complete === false || list(result.failures).length)
        throw new Error('dws conversation discovery incomplete')
    } catch (error) { failures.push(error) }
    for (const target of route.values()) {
      if (signal.aborted) break
      const seen = new Set(target.threads)
      try {
        const flags = target.kind === 'dm' && !target.peerId ? ['--conversation-id', target.id] : targetFlags(target)
        const history = await query(['+chat-messages', ...flags, '--start', iso(from), '--end', end,
          '--order', 'asc', '--page-all', '--limit', '100', '--no-reactions'])
        const denials = list(history.failures).map(historyDenial)
        if (denials.length && denials.every(Boolean) && history.hasMore !== true && !list(history.messages ?? history.items).length)
          throw new HistoryDenied(denials.every(denial => denial?.system))
        if (!Array.isArray(history.messages ?? history.items)) throw new Error('Missing history result')
        for (const value of list(history.messages ?? history.items)) {
          const thread = record(value)
          const threadId = str(thread.threadId, thread.openConvThreadId)
          if (threadId && target.kind === 'group') seen.add(threadId)
          admitted(value, target)
        }
        if (history.complete === false || history.hasMore === true || list(history.failures).length) throw new Error('dws history incomplete')
      } catch (error) {
        if (target.kind === 'dm' && error instanceof HistoryDenied && !hasOrg.has(target.id) &&
          (error.system || systemPeers.has(target.id)) && !signal.aborted) {
          this.historySkipped.push({ conversation: target.id, reason: 'CrossOrgPermissionDenied' })
        } else failures.push(error)
      }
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

  avatarDirectory(account: Account, signal: AbortSignal, preferredGroups?: string[]) {
    return fetchAvatarDirectory((args, abort) => this.query(args, abort), account, signal, preferredGroups)
  }

  private visuals(account: Account, kind: Conversation['kind'], row: Record<string, unknown>): Visuals {
    const avatarUrl = this.avatars.register(account.profile, resolveAvatarUrl(str(row.avatarUrl, row.avatar, row.avatarMediaId, row.iconUrl, row.icon)))
    const memberAvatars = kind === 'group' ? [...new Set(list(row.memberAvatars).slice(0, 12).flatMap(value => {
      const raw = typeof value === 'string' ? value : str(record(value).avatarUrl, record(value).avatar, record(value).memberAvatarMediaId)
      const avatar = this.avatars.register(account.profile, resolveAvatarUrl(raw))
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
      recoverPeer(rows, messages, account, target, options.candidate)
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

  async createGroup(account: Account, name: string, members: string[]) {
    const result = await this.query(['--profile', account.profile, 'chat', '+chat-create', '--name', name,
      '--users', members.join(','), '-f', 'json', '--yes'])
    const id = exactId(result.openConversationId ?? record(result.result).openConversationId)
    if (!id) throw new Error('Group creation unconfirmed')
    return id
  }

  async send(account: Account, target: Target, text: string, key: string, replyTo?: string): Promise<Delivery> {
    if (replyTo !== undefined && !replyTo.trim()) return { state: 'failed' }
    if (!replyTo && !(target.kind === 'group' ? target.id : target.peerId)?.trim()) return { state: 'failed' }
    // DWS renders ordinary quoted replies as plain text. Preserve an explicit quote instead of silently dropping it.
    const markdown = /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/i.test(text)
    if (/!\s*\[/.test(text)) return { state: 'failed' }
    const flags = replyTo ? [...(target.kind === 'group' ? targetFlags(target) : []), '--message-id', replyTo, '--content', '-']
      : [...targetFlags(target), '--msg-type', markdown ? 'markdown' : 'text', markdown ? '--markdown' : '--text', '-']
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

/** Permanent permission refusal from a history read, distinct from transport failures. */
class HistoryDenied extends Error {
  constructor(readonly system: boolean) { super('History unavailable') }
}
function hasOrganization(row: Record<string, unknown>) {
  return [row, record(row.peer)].some(source => Object.entries(source).some(([key, value]) =>
    /^(?:peer_?)?(?:corp|org|organization)(?:_?(?:id|name))?$/i.test(key) && value != null && value !== ''))
}
function systemAccount(row: Record<string, unknown>) {
  const type = str(row.senderType, row.peerType, row.accountType, record(row.peer).type).toLowerCase()
  return row.isSystem === true || row.isSystemAccount === true || ['system', 'service', 'service_account'].includes(type)
}
const systemMessage = (row: Record<string, unknown>) => /无组织归属|系统账号单聊/.test(str(row.message))
function unaffiliatedSystem(row: Record<string, unknown>) {
  if (hasOrganization(row)) return false
  return systemAccount(row) || systemMessage(row)
}
function historyDenial(value: unknown) {
  const envelope = record(value)
  const error = record(envelope.error ?? value)
  const details = record(error.details)
  const layers = [envelope, error, details]
  if (layers.some(hasOrganization)) return
  // DWS may omit retryable only for a server denial with an explicit system DM message.
  const serverDenial = envelope.error === error && error.server_error_code === 'CrossOrgPermissionDenied'
  if (layers.every(row => row.retryable === undefined) && !(serverDenial && systemMessage(error))) return
  let matched = false
  for (const row of layers) {
    if (row.retryable !== undefined && row.retryable !== false) return
    const statuses = [row.status, row.statusCode, row.status_code, row.http_status]
    if (statuses.some(value => Number(value) >= 500 || [401, 408, 429].includes(Number(value)))) return
    // Numeric CLI exit code 1 wraps only the server code on this same error object.
    const wrapped = row === error && serverDenial && row.code === 1
    for (const code of [row.server_error_code, wrapped ? undefined : row.code, row.errorCode]) {
      if (code === 'CrossOrgPermissionDenied') matched = true
      else if (code !== undefined) return
    }
  }
  if (matched) return new HistoryDenied(unaffiliatedSystem(error) || unaffiliatedSystem(details))
}
