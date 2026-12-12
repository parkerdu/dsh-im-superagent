import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { incoming, senderOpenDingTalkId, type Connection, type Delivery, type DirectoryEntry, type HistoryTarget, type Incoming, type StreamKind } from './dws.ts'
import { Memory, ProjectionBlocked, defaultMemoryRoot, priority, type Generate, type MemoryInput } from './memory.ts'
import { PanelApproval, sha256, type PanelProof } from './approval.ts'
import { DingTalkError } from './errors.ts'
import { normalizeOutbound } from './text.ts'

export { DingTalkError } from './errors.ts'
import type { Account, ChatMessage, ChatPage, Conversation, DingTalkStatus, Draft, JobView, ManualInput, MemoryView,
  SendInput, SendResult, SendState } from './types.ts'

const OVERLAP = 120_000
const UNDO = 5000
const UI_RETRY = 60_000
const reviewStates = "'pending_review', 'stale_pending', 'send_failed'"
const remotePreviews = `
  SELECT at, text, priority, tie FROM (
    SELECT m.at,m.text,3 AS priority,m.seq AS tie FROM dt_message m
    WHERE m.profile=c.profile AND m.conversation=c.id AND trim(m.text,char(9,10,13,32))<>''
    ORDER BY m.at DESC,m.seq DESC LIMIT 1
  ) UNION ALL SELECT at, text, priority, tie FROM (
    SELECT h.at,json_extract(h.value,'$.text') AS text,1 AS priority,h.seq AS tie FROM dt_display_message h
    WHERE h.profile=c.profile AND h.conversation=c.id AND trim(json_extract(h.value,'$.text'),char(9,10,13,32))<>''
      AND NOT EXISTS (SELECT 1 FROM dt_message m WHERE m.profile=h.profile AND m.conversation=h.conversation AND m.id=h.id
        AND trim(m.text,char(9,10,13,32))<>'')
    ORDER BY h.at DESC,h.seq DESC LIMIT 1
  )`
const preview = `${remotePreviews} UNION ALL SELECT at, text, priority, tie FROM (
    SELECT d.at,json_extract(d.value,'$.text') AS text,2 AS priority,d.rowid AS tie FROM dt_draft d
    WHERE d.profile=c.profile AND d.conversation=c.id AND d.state IN (${reviewStates})
      AND trim(json_extract(d.value,'$.text'),char(9,10,13,32))<>''
    ORDER BY d.at DESC,d.rowid DESC LIMIT 1
  ) ORDER BY at DESC,priority DESC,tie DESC LIMIT 1`
const HISTORY_SLICE = 6 * 60 * 60_000
const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const inputText = z.string().max(24_000).refine(value => !value.includes('\0'))
const textSchema = inputText.transform(normalizeOutbound).refine(value => !!value.trim())
const feedbackSchema = inputText.refine(value => !!value.trim())
interface SendRow {
  key: string; profile: string; conversation: string; clientId: string; draftId: string | null
  text: string; replyTo: string | null; state: SendState; messageId: string | null
}
interface DraftRow { value: string; cutoff: number; expired: number | null; previousState: Draft['state'] | null }
interface JobRow extends JobView { input: string; draftId: string | null }
interface PreviewRequest { account: Account; entries: DirectoryEntry[]; epoch: number; connection: AbortSignal }

const conflict = () => new DingTalkError(409, 'conflict')
const missing = () => new DingTalkError(404, 'missing')

/** Personal IM archive, review state, and durable jobs. This service has no core reply or outbox dependency. */
export class DingTalk {
  private statusValue: DingTalkStatus
  private readonly lifetime = new AbortController()
  private watcher?: AbortController
  private listening?: Promise<void>
  private stopping?: Promise<void>
  private memoryRun?: Promise<void>
  private recovery?: Promise<void>
  private readonly projectionRetries = new Set<Promise<void>>()
  private draftRun?: Promise<void>
  private readonly sends = new Set<Promise<SendResult>>()
  private readonly descriptions = new Map<string, { at: number; epoch: number; peerId?: string; task: Promise<void> }>()
  private readonly directories = new Map<string, Promise<{ count: number }>>()
  private readonly initializedDirectories = new Set<string>()
  private accountEpoch = 0
  private readonly peerAttempts = new Map<string, number>()
  private readonly previewAttempts = new Map<string, number>()
  private previewRun?: Promise<void>
  private previewInFlight = new Map<string, number>()
  private readonly previewRetries = new Map<string, DirectoryEntry>()
  private previewRetryTimer?: ReturnType<typeof setTimeout>
  private queuedPreviews?: PreviewRequest
  private deferredPreviews?: PreviewRequest
  private readonly displayReads = new Map<string, Promise<{ count: number }>>()
  private memory?: Memory
  private enabled = false
  readonly #approval: PanelApproval

  constructor(private readonly db: DatabaseSync, private readonly atomic: <T>(work: () => T) => T,
    private readonly dws: Connection | undefined, private readonly generate: Generate, private readonly memoryPath?: string,
    private readonly now: () => number = Date.now, private readonly reconnectMs = 2000,
    private readonly report: (error: unknown) => void = () => {}, private readonly selectedProfile?: string, expectedDws = !!dws, approvalDigest?: string,
    private readonly catchupRetryMs = 10_000, private readonly modelJobs = true) {
    this.#approval = new PanelApproval(now, approvalDigest)
    this.statusValue = { loggedIn: false, connectionState: 'disconnected', reason: dws ? 'signed_out' : expectedDws ? 'cli_unavailable' : 'disabled' }
    db.exec(`
      CREATE TABLE IF NOT EXISTS dt_profile (profile TEXT PRIMARY KEY, account TEXT NOT NULL, checkpoint INTEGER, lastEvent INTEGER, catchupStart INTEGER);
      CREATE TABLE IF NOT EXISTS dt_active (id INTEGER PRIMARY KEY CHECK(id = 1), profile TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dt_conversation (
        profile TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, peerId TEXT,
        pinned INTEGER NOT NULL DEFAULT 0, readSeq INTEGER NOT NULL DEFAULT 0, members INTEGER, muted INTEGER,
        directoryOnly INTEGER NOT NULL DEFAULT 0, directoryAt INTEGER NOT NULL DEFAULT 0,
        historyLoaded INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(profile, id)
      );
      CREATE TABLE IF NOT EXISTS dt_message (
        seq INTEGER PRIMARY KEY, profile TEXT NOT NULL, id TEXT NOT NULL, conversation TEXT NOT NULL, at INTEGER NOT NULL,
        own INTEGER NOT NULL, mentioned INTEGER NOT NULL, senderId TEXT NOT NULL, text TEXT NOT NULL,
        clientId TEXT, value TEXT NOT NULL, raw TEXT, UNIQUE(profile, id), UNIQUE(profile, clientId)
      );
      CREATE INDEX IF NOT EXISTS dt_message_chat ON dt_message(profile, conversation, at, seq);
      CREATE TABLE IF NOT EXISTS dt_display_message (
        seq INTEGER PRIMARY KEY, profile TEXT NOT NULL, id TEXT NOT NULL, conversation TEXT NOT NULL, at INTEGER NOT NULL,
        value TEXT NOT NULL, UNIQUE(profile, id)
      );
      CREATE INDEX IF NOT EXISTS dt_display_chat ON dt_display_message(profile, conversation, at, seq);
      CREATE TABLE IF NOT EXISTS dt_thread (profile TEXT NOT NULL, conversation TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(profile, conversation, id));
      CREATE TABLE IF NOT EXISTS dt_draft (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL, conversation TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL,
        cutoff INTEGER NOT NULL, expired INTEGER, previousState TEXT, value TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dt_draft_chat ON dt_draft(profile, conversation, state);
      CREATE TABLE IF NOT EXISTS dt_send (
        key TEXT PRIMARY KEY, profile TEXT NOT NULL, conversation TEXT NOT NULL, clientId TEXT NOT NULL, draftId TEXT,
        text TEXT NOT NULL, replyTo TEXT, state TEXT NOT NULL, messageId TEXT, UNIQUE(profile, clientId)
      );
      CREATE INDEX IF NOT EXISTS dt_send_message ON dt_send(profile, messageId);
      CREATE TABLE IF NOT EXISTS dt_job (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, profile TEXT NOT NULL, conversation TEXT NOT NULL,
        kind TEXT NOT NULL, state TEXT NOT NULL, priority INTEGER NOT NULL, at INTEGER NOT NULL,
        version INTEGER, input TEXT NOT NULL, draftId TEXT
      );
      UPDATE dt_job SET state = 'queued' WHERE state = 'running';
      UPDATE dt_send SET state = 'delivery_unknown' WHERE state = 'sending';
    `)
    if (!this.rows<{ name: string }>('PRAGMA table_info(dt_profile)').some(column => column.name === 'catchupStart')) {
      db.exec('ALTER TABLE dt_profile ADD COLUMN catchupStart INTEGER')
    }
    const conversationColumns = this.rows<{ name: string }>('PRAGMA table_info(dt_conversation)').map(column => column.name)
    if (!conversationColumns.includes('visuals')) db.exec("ALTER TABLE dt_conversation ADD COLUMN visuals TEXT NOT NULL DEFAULT '{}'")
    if (!conversationColumns.includes('directoryOnly')) db.exec('ALTER TABLE dt_conversation ADD COLUMN directoryOnly INTEGER NOT NULL DEFAULT 0')
    if (!conversationColumns.includes('directoryAt')) db.exec('ALTER TABLE dt_conversation ADD COLUMN directoryAt INTEGER NOT NULL DEFAULT 0')
    if (!conversationColumns.includes('historyLoaded')) db.exec('ALTER TABLE dt_conversation ADD COLUMN historyLoaded INTEGER NOT NULL DEFAULT 0')
    this.atomic(() => {
      for (const row of this.rows<DraftRow>("SELECT value, cutoff FROM dt_draft WHERE state = 'sending'")) {
        this.put({ ...this.draftValue(row), state: 'delivery_unknown' })
      }
    })
    const profile = this.selectedProfile || this.one<{ profile: string }>('SELECT profile FROM dt_active WHERE id = 1')?.profile
    const saved = profile && this.one<{ account: string; lastEvent: number | null }>('SELECT account, lastEvent FROM dt_profile WHERE profile = ?', profile)
    if (saved) {
      const { profile, userId, name, org } = JSON.parse(saved.account) as Account
      this.statusValue = { ...this.statusValue, account: { profile, userId, name, org }, lastEventAt: saved.lastEvent ?? undefined }
    }
  }

  private rows<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).all(...args) as unknown as T[] }
  private one<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).get(...args) as T | undefined }
  private run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args) }
  private get memories() { return this.memory ??= new Memory(this.memoryPath, this.generate) }

  status() { return this.statusValue }
  private invalidateAccountReads() {
    this.accountEpoch++
    this.queuedPreviews = undefined
    this.deferredPreviews = undefined
    this.previewInFlight.clear()
    this.previewRetries.clear()
    this.clearPreviewRetryTimer()
    if (this.statusValue.directoryState === 'loading') this.statusValue = { ...this.statusValue, directoryState: 'failed' }
  }
  async checkLogin(): Promise<boolean> {
    if (!this.dws) return false
    try {
      const { account, loggedIn } = await this.dws.account()
      if (this.lifetime.signal.aborted) return false
      const previous = this.statusValue.account
      const changed = account?.profile !== previous?.profile || account?.selfOpenDingTalkId !== previous?.selfOpenDingTalkId
        || loggedIn !== this.statusValue.loggedIn
      if (changed) this.invalidateAccountReads()
      if (account) this.atomic(() => {
        this.run('INSERT INTO dt_profile(profile, account) VALUES (?, ?) ON CONFLICT(profile) DO UPDATE SET account = excluded.account',
          account.profile, JSON.stringify(account))
        this.run('INSERT INTO dt_active VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET profile = excluded.profile', account.profile)
        this.reclassifyDisplay(account)
      })
      const accountChanged = account && this.statusValue.account?.profile !== account.profile
      const lastEvent = accountChanged ? this.one<{ lastEvent: number | null }>('SELECT lastEvent FROM dt_profile WHERE profile = ?', account.profile)?.lastEvent
        : this.statusValue.lastEventAt
      this.statusValue = { account: account ?? (previous && { ...previous, selfOpenDingTalkId: undefined, avatarUrl: undefined }), loggedIn,
        connectionState: loggedIn ? 'reconnecting' : 'disconnected', lastEventAt: lastEvent ?? undefined,
        ...(!accountChanged ? { directoryState: this.statusValue.directoryState } : {}),
        ...(loggedIn ? { historyIncomplete: true,
          ...(!accountChanged && this.statusValue.reason === 'catchup_failed' ? { reason: 'catchup_failed' as const } : {}) } : { reason: 'signed_out' }) }
      return loggedIn
    } catch {
      this.invalidateAccountReads()
      const account = this.statusValue.account
      this.statusValue = { ...this.statusValue, account: account && { ...account, selfOpenDingTalkId: undefined, avatarUrl: undefined },
        loggedIn: false, connectionState: 'disconnected', reason: 'cli_unavailable' }
      return false
    }
  }

  start() {
    if (this.enabled || this.lifetime.signal.aborted) return
    this.enabled = true
    if (existsSync(join(this.memoryPath ?? defaultMemoryRoot(), '.ledger.sqlite'))) {
      void this.recoverMemory().catch(() => this.report(new Error('DingTalk memory recovery failed')))
    }
    this.kick()
    this.listen(this.statusValue.loggedIn)
  }
  refresh() {
    if (this.enabled && this.dws) {
      if (this.statusValue.loggedIn) this.statusValue = { ...this.statusValue, connectionState: 'reconnecting' }
      this.invalidateAccountReads()
      this.watcher?.abort()
    }
    return this.status()
  }
  private listen(checked: boolean) {
    if (!this.dws || this.lifetime.signal.aborted) return
    this.listening = this.watch(checked).catch(this.report)
  }
  private async watch(checked: boolean) {
    const signal = this.lifetime.signal
    while (!signal.aborted) {
      const attempt = this.watcher = new AbortController()
      const local = AbortSignal.any([signal, attempt.signal])
      const loggedIn = checked ? this.statusValue.loggedIn : await this.checkLogin()
      checked = false
      const account = this.statusValue.account
      if (loggedIn && account && !local.aborted) await this.connect(account, attempt, local)
      if (signal.aborted) break
      await delay(this.reconnectMs, undefined, { signal }).catch(() => {})
    }
  }
  private async connect(account: Account, attempt: AbortController, signal: AbortSignal) {
    const dws = this.dws!
    const start = this.now()
    this.run('UPDATE dt_profile SET catchupStart = COALESCE(catchupStart, ?) WHERE profile = ?', start, account.profile)
    const saved = this.one<{ checkpoint: number | null; catchupStart: number }>(
      'SELECT checkpoint, catchupStart FROM dt_profile WHERE profile = ?', account.profile)!
    const from = Math.max(0, (saved.checkpoint ?? saved.catchupStart) - OVERLAP)
    let readyCompletedAt = start
    let liveBoundary = 0
    let caughtUp = false
    const ready = new Set<StreamKind>()
    let fullyReady: () => void = () => {}
    const both = new Promise<void>(resolve => { fullyReady = resolve })
    const lost = () => {
      if (signal.aborted) return
      this.invalidateAccountReads()
      attempt.abort()
      if (!this.lifetime.signal.aborted) this.statusValue = { ...this.statusValue, connectionState: 'reconnecting', historyIncomplete: true }
    }
    const persist = (item: Incoming, live: boolean) => {
      if (signal.aborted) return
      try {
        if (this.ingest(account, item) && live) {
          liveBoundary = Math.max(liveBoundary, Math.min(this.now(), item.message.at))
          if (caughtUp) this.advanceCheckpoint(account.profile, liveBoundary)
        }
      } catch (error) { this.report(error); lost() }
    }
    const streams = (['all-direct', 'at-me'] as const).map(kind =>
      dws.stream(account, kind, signal, () => {
        if (signal.aborted || ready.has(kind)) return
        ready.add(kind)
        if (ready.size === 2) {
          readyCompletedAt = Math.max(start, this.now())
          fullyReady()
        }
      }, raw => {
        const item = incoming(raw, account, kind, undefined, this.dws?.avatars)
        if (item) persist(item, true)
      }, lost).finally(lost))
    const ended = Promise.allSettled(streams)
    await Promise.race([both, ended])
    if (!signal.aborted) {
      this.statusValue = { ...this.statusValue, connectionState: 'connected', historyIncomplete: true }
      if (!this.initializedDirectories.has(account.profile)) void this.refreshDirectory(account.profile).catch(() => {})
    }
    while (!signal.aborted && !caughtUp) {
      try {
        const until = readyCompletedAt
        for (let cursor = from; cursor < until && !signal.aborted;) {
          const end = Math.min(until, cursor + HISTORY_SLICE)
          await dws.catchUp(account, this.targets(account.profile), cursor, end, signal, item => persist(item, false))
          cursor = end
        }
        if (signal.aborted) break
        this.advanceCheckpoint(account.profile, Math.max(until, liveBoundary))
        caughtUp = true
        this.statusValue = { ...this.statusValue, reason: undefined, historyIncomplete: false }
      } catch {
        if (signal.aborted) break
        this.statusValue = { ...this.statusValue, reason: 'catchup_failed', historyIncomplete: true }
        await delay(this.catchupRetryMs, undefined, { signal }).catch(() => {})
        readyCompletedAt = Math.max(readyCompletedAt, this.now())
      }
    }
    await ended
    if (!this.lifetime.signal.aborted) this.statusValue = { ...this.statusValue, connectionState: 'reconnecting', historyIncomplete: true }
  }

  private advanceCheckpoint(profile: string, boundary: number) {
    this.run('UPDATE dt_profile SET checkpoint = MAX(COALESCE(checkpoint, 0), ?), catchupStart = NULL WHERE profile = ?', boundary, profile)
  }

  private targets(profile: string): HistoryTarget[] {
    return this.rows<HistoryTarget>(`SELECT id, kind, title, peerId FROM dt_conversation c WHERE profile = ?
      AND (directoryOnly = 0 OR EXISTS (SELECT 1 FROM dt_send s WHERE s.profile = c.profile AND s.conversation = c.id))`, profile).map(row => ({
      ...row, receipts: this.rows<{ messageId: string }>(`SELECT messageId FROM dt_send WHERE profile=? AND conversation=?
        AND state='delivery_unknown' AND messageId IS NOT NULL`, profile, row.id).map(send => send.messageId),
      threads: this.rows<{ id: string }>('SELECT id FROM dt_thread WHERE profile = ? AND conversation = ?', profile, row.id).map(thread => thread.id),
    }))
  }
  private profile(expected?: string) {
    const active = this.statusValue.account?.profile
    if (expected !== undefined && expected !== active) throw conflict()
    return active
  }
  private requireProfile(expected: string) {
    const profile = this.profile(expected)
    if (!profile) throw missing()
    return profile
  }
  private conversation(profile: string, id: string) {
    const row = this.one<Conversation & { historyLoaded: number }>(
      'SELECT id, kind, title, peerId, historyLoaded FROM dt_conversation WHERE profile = ? AND id = ?', profile, id)
    if (!row) throw missing()
    return row
  }
  private draftValue(row: DraftRow): Draft {
    const draft = JSON.parse(row.value) as Draft
    return { ...draft, text: normalizeOutbound(draft.text), originalText: normalizeOutbound(draft.originalText),
      ...(draft.submittedText !== undefined ? { submittedText: normalizeOutbound(draft.submittedText) } : {}) }
  }
  private requireDraft(profile: string, id: string, revision: number) {
    const row = this.one<DraftRow>('SELECT value, cutoff, expired, previousState FROM dt_draft WHERE profile = ? AND id = ?', profile, id)
    if (!row) throw missing()
    const draft = this.draftValue(row)
    if (draft.revision !== revision) throw conflict()
    return { draft, row }
  }
  private put(draft: Draft) {
    this.run('UPDATE dt_draft SET value = ?, state = ?, at = ? WHERE id = ?', JSON.stringify(draft), draft.state, draft.at, draft.id)
  }
  private message(profile: string, id: string): ChatMessage | undefined {
    const row = this.one<{ value: string }>('SELECT value FROM dt_message WHERE profile = ? AND id = ?', profile, id)
    return row && JSON.parse(row.value) as ChatMessage
  }
  private persistMessage(profile: string, message: ChatMessage, raw?: unknown) {
    return this.run(`INSERT INTO dt_message(profile,id,conversation,at,own,mentioned,senderId,text,clientId,value,raw)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, profile, message.id, message.conversation, message.at, Number(message.own),
    Number(message.mentioned), message.senderId, message.text, message.clientMsgId ?? null, JSON.stringify(message), raw === undefined ? null : JSON.stringify(raw))
  }

  ingest(account: Account, item: Incoming): boolean {
    const { profile } = account
    const { conversation, message, raw } = item
    const persisted = this.atomic(() => {
      const sent = this.one<SendRow>(`SELECT * FROM dt_send WHERE profile = ? AND conversation = ?
        AND (clientId = ? OR key = ? OR messageId = ?) LIMIT 1`,
      profile, conversation.id, message.clientMsgId ?? null, message.clientMsgId ?? null, message.id)
      if (sent) {
        if (sent.state === 'sent') return false
        this.delivered(account, sent, message.id, message.at, raw)
        return true
      }
      if (conversation.kind === 'group' && !message.mentioned && !item.outbound && !message.own) return false
      if (message.threadId) this.run('INSERT OR IGNORE INTO dt_thread VALUES (?, ?, ?)', profile, conversation.id, message.threadId)
      if (item.outbound || message.own) {
        if (message.senderOpenDingTalkId && message.senderOpenDingTalkId === account.selfOpenDingTalkId &&
          this.one('SELECT 1 FROM dt_conversation WHERE profile=? AND id=? AND kind=?', profile, conversation.id, conversation.kind)) {
          this.putDisplay(account, conversation.id, message)
        }
        return false
      }
      const storedPeer = conversation.kind === 'dm'
        ? this.one<{ peerId: string | null }>('SELECT peerId FROM dt_conversation WHERE profile = ? AND id = ?', profile, conversation.id)?.peerId
        : null
      this.run(`INSERT INTO dt_conversation(profile,id,kind,title,peerId) VALUES(?,?,?,?,?)
        ON CONFLICT(profile,id) DO UPDATE SET directoryOnly = 0,
          title = CASE WHEN excluded.title = excluded.id THEN title ELSE excluded.title END,
          peerId = COALESCE(excluded.peerId, peerId)`,
      profile, conversation.id, conversation.kind, conversation.title, storedPeer?.trim() ? storedPeer : conversation.peerId?.trim() || null)
      const inserted = this.persistMessage(profile, message, raw)
      if (!inserted.changes) return false
      const sequence = Number(inserted.lastInsertRowid)
      this.run('UPDATE dt_profile SET lastEvent = MAX(COALESCE(lastEvent, 0), ?) WHERE profile = ?', this.now(), profile)
      if (this.statusValue.account?.profile === profile) this.statusValue = { ...this.statusValue, lastEventAt: this.now() }
      for (const row of this.rows<DraftRow>(`SELECT value, cutoff FROM dt_draft WHERE profile = ? AND conversation = ? AND state IN (${reviewStates})`, profile, conversation.id)) {
        const draft = this.draftValue(row)
        if (sequence > row.cutoff && message.at >= (this.message(profile, draft.replyTo)?.at ?? 0)) {
          this.put({ ...draft, state: draft.state === 'send_failed' ? draft.state : 'stale_pending', staleNewMsgCount: draft.staleNewMsgCount + 1 })
        }
      }
      this.enqueue('observation', profile, message, conversation, 0)
      const draft: Draft = { id: hash(profile, message.id), conversation: conversation.id, replyTo: message.id, revision: 1, state: 'generating',
        text: '', originalText: '', at: message.at, staleNewMsgCount: 0 }
      this.run('INSERT INTO dt_draft(id,profile,conversation,state,at,cutoff,value) VALUES(?,?,?,?,?,?,?)',
        draft.id, profile, conversation.id, draft.state, draft.at, sequence, JSON.stringify(draft))
      return true
    })
    this.kick()
    if (conversation.kind === 'group' && !message.own && this.message(profile, message.id)) this.describe(account, conversation)
    return persisted
  }

  private describe(account: Account, conversation: Incoming['conversation']) {
    const dws = this.dws
    if (!dws?.describe || this.lifetime.signal.aborted) return
    const key = JSON.stringify([account.profile, conversation.id])
    const epoch = this.accountEpoch
    const previous = this.descriptions.get(key)
    if (previous?.epoch === epoch && previous.peerId === conversation.peerId && this.now() - previous.at < 600_000) return
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10_000)])
    const task = dws.describe(account, conversation, signal).then(details => {
      if (signal.aborted || epoch !== this.accountEpoch || this.descriptions.get(key)?.task !== task) return
      this.applyDetails(account.profile, conversation, details)
    }).catch(() => { /* The archived conversation remains usable while metadata is unavailable. */ })
    this.descriptions.set(key, { at: this.now(), epoch, peerId: conversation.peerId, task })
  }

  private context(profile: string, conversation: string) {
    const rows = this.rows<{ value: string }>('SELECT value FROM dt_message WHERE profile = ? AND conversation = ? ORDER BY at DESC, seq DESC LIMIT 24', profile, conversation)
    let left = 12_000
    return rows.map(row => {
      const { id, at, sender, senderId, text, own } = JSON.parse(row.value) as ChatMessage
      const cut = text.slice(0, Math.min(left, 2500))
      left -= cut.length
      return { id, at, sender, senderId, text: cut, own }
    }).reverse()
  }
  private observationContext(profile: string, source: ChatMessage) {
    const nearby = (before: boolean) => {
      const comparator = before ? '<' : '>'
      const order = before ? 'DESC' : 'ASC'
      return this.rows<{ value: string }>(`SELECT value FROM dt_message WHERE profile = ? AND conversation = ?
        AND (at, seq) ${comparator} (?, (SELECT seq FROM dt_message WHERE profile = ? AND id = ?))
        ORDER BY at ${order}, seq ${order} LIMIT 12`, profile, source.conversation, source.at, profile, source.id)
        .map(row => JSON.parse(row.value) as ChatMessage)
    }
    const before = nearby(true), after = nearby(false)
    const bounded = (message: ChatMessage, max: number) => {
      const { id, at, sender, senderId, text, own, replyTo } = message
      return { id, at, sender, senderId, text: text.slice(0, max), own, replyTo }
    }
    const quoted = source.replyTo ? this.message(profile, source.replyTo) : undefined
    return { source: { ...bounded(source, 4000), ...(quoted?.conversation === source.conversation ? { quote: bounded(quoted, 800) } : {}) },
      conversationContext: [
      ...before.reverse().map(message => bounded(message, 300)), ...after.map(message => bounded(message, 300)),
    ] }
  }

  private participants(profile: string, conversation: string) {
    return this.rows<{ senderId: string }>(`SELECT DISTINCT senderId FROM dt_message WHERE profile = ? AND conversation = ? AND own = 0`, profile, conversation)
      .map(row => row.senderId)
  }
  private enqueue(kind: MemoryInput['kind'], profile: string, message: ChatMessage, peer: Pick<Conversation, 'id' | 'kind' | 'title'>,
    revision: number, details: Pick<MemoryInput, 'originalDraft' | 'correctionFeedback' | 'editedText'> = {}, draftId?: string) {
    const id = hash(kind, profile, draftId ?? message.id, String(revision))
    const input: MemoryInput = { kind, account: profile, conversation: peer.id, participants: this.participants(profile, peer.id),
      sourceId: message.id, sourceAt: kind === 'observation' ? message.at : this.now(), revision,
      peerInfo: { id: message.senderId, name: message.sender, kind: peer.kind },
      conversationContext: kind === 'observation' ? [] : this.context(profile, peer.id), ...details }
    this.run(`INSERT OR IGNORE INTO dt_job(id,profile,conversation,kind,state,priority,at,input,draftId)
      VALUES(?,?,?,?,'queued',?,?,?,?)`, id, profile, peer.id, kind, priority[kind], this.now(), JSON.stringify(input), draftId ?? null)
    return id
  }

  pending() {
    const profile = this.profile()
    const count = profile ? this.one<{ count: number }>(`SELECT COUNT(*) AS count FROM dt_draft WHERE profile = ? AND state IN (${reviewStates})`, profile)?.count ?? 0 : 0
    return { count }
  }
  refreshDirectory(expected: string) {
    const account = this.readyAccount(expected)
    const { profile } = account
    const epoch = this.accountEpoch
    const key = JSON.stringify([profile, epoch])
    const pending = this.directories.get(key)
    if (pending) return pending
    const state = (directoryState: DingTalkStatus['directoryState']) => {
      if (epoch === this.accountEpoch) this.statusValue = { ...this.statusValue, directoryState }
    }
    state('loading')
    const connection = this.watcher!.signal
    const signal = AbortSignal.any([this.lifetime.signal, connection])
    const task = this.dws!.directory(account, signal).then(entries => {
      signal.throwIfAborted()
      if (epoch !== this.accountEpoch || this.statusValue.connectionState !== 'connected') throw conflict()
      this.atomic(() => {
        for (const entry of entries) {
          const { id, kind, title, peerId, updatedAt, ...visuals } = entry
          this.run(`INSERT INTO dt_conversation(profile,id,kind,title,peerId,directoryOnly,directoryAt,visuals)
            VALUES(?,?,?,?,?,1,?,?) ON CONFLICT(profile,id) DO UPDATE SET
              title = CASE WHEN excluded.title = excluded.id THEN title ELSE excluded.title END,
              peerId = CASE WHEN excluded.peerId IS NOT NULL AND (peerId IS NULL OR trim(peerId,char(9,10,13,32,160))='')
                THEN excluded.peerId ELSE peerId END, directoryAt = MAX(directoryAt, excluded.directoryAt),
              visuals = json_patch(visuals, excluded.visuals)
            WHERE kind = excluded.kind`, profile, id, kind, title, peerId ?? null, updatedAt, JSON.stringify(visuals))
        }
      })
      this.schedulePreviews({ account, entries, epoch, connection })
      this.initializedDirectories.add(profile)
      state('ready')
      return { count: entries.length }
    }).catch(() => {
      state('failed')
      throw new DingTalkError(503, 'offline')
    }).finally(() => this.directories.delete(key))
    this.directories.set(key, task)
    return task
  }

  private reclassifyDisplay(account: Account) {
    this.run(`UPDATE dt_display_message SET value=json_set(value,'$.own',json(CASE WHEN
      json_extract(value,'$.senderOpenDingTalkId')=? THEN 'true' ELSE 'false' END))
      WHERE profile=? AND json_extract(value,'$.own') IS NOT
        COALESCE(json_extract(value,'$.senderOpenDingTalkId')=?,0)`,
    account.selfOpenDingTalkId ?? null, account.profile, account.selfOpenDingTalkId ?? null)
  }

  private putDisplay(account: Account, id: string, message: ChatMessage) {
    if (message.conversation !== id) return
    const value = { ...message, own: !!message.senderOpenDingTalkId && message.senderOpenDingTalkId === account.selfOpenDingTalkId }
    this.run(`INSERT INTO dt_display_message(profile,id,conversation,at,value)
      VALUES(?,?,?,?,?) ON CONFLICT(profile,id) DO UPDATE SET value = json_set(json_patch(dt_display_message.value, excluded.value),'$.at',dt_display_message.at)
      WHERE conversation = excluded.conversation AND
        (json_extract(dt_display_message.value,'$.senderOpenDingTalkId') IS NULL OR json_extract(excluded.value,'$.senderOpenDingTalkId') IS NOT NULL)
        AND (at = excluded.at OR
          (json_extract(dt_display_message.value,'$.senderOpenDingTalkId') IS NULL AND json_extract(excluded.value,'$.senderOpenDingTalkId') IS NOT NULL))`,
    account.profile, message.id, id, message.at, JSON.stringify(value))
  }

  private canRead(attempts: Map<string, number>, key: string, record = false) {
    if (this.now() - (attempts.get(key) ?? -Infinity) < UI_RETRY) return false
    if (record) {
      attempts.delete(key)
      if (attempts.size >= 1024) attempts.delete(attempts.keys().next().value!)
      attempts.set(key, this.now())
    }
    return true
  }

  private schedulePreviews(request: PreviewRequest, retryOnly = false) {
    if (!this.dws?.preview || !this.previewActive(request)) return
    if (this.previewRun) {
      for (const entry of request.entries) {
        if (entry.updatedAt > (this.previewInFlight.get(entry.id) ?? Infinity) &&
            entry.updatedAt >= (this.previewRetries.get(entry.id)?.updatedAt ?? 0)) {
          this.previewRetries.set(entry.id, entry)
        }
      }
      this.queuedPreviews = this.mergePreviews(this.queuedPreviews, request)
      return
    }
    this.clearPreviewRetryTimer()
    const batch = retryOnly ? request : this.mergePreviews(this.deferredPreviews, request)
    if (!retryOnly) this.deferredPreviews = undefined
    this.previewRun = this.fillPreviews(batch).then(entries => {
      // Candidates beyond this batch can participate when another directory refresh arrives.
      if (!retryOnly && entries.length && this.previewActive(batch)) this.deferredPreviews = { ...batch, entries }
    }).catch(() => { /* Previews are best effort. */ }).finally(() => {
      this.previewRun = undefined
      const queued = this.queuedPreviews
      this.queuedPreviews = undefined
      if (queued) this.schedulePreviews(queued)
      else this.resumePreviewRetries(batch)
    })
  }

  private mergePreviews(previous: PreviewRequest | undefined, latest: PreviewRequest): PreviewRequest {
    if (previous?.epoch !== latest.epoch || previous.account.profile !== latest.account.profile || previous.connection !== latest.connection) return latest
    const entries = new Map(previous.entries.map(entry => [entry.id, entry]))
    for (const entry of latest.entries) entries.set(entry.id, entry)
    return { ...latest, entries: [...entries.values()] }
  }

  private previewActive({ epoch, connection }: Pick<PreviewRequest, 'epoch' | 'connection'>) {
    return !this.lifetime.signal.aborted && !connection.aborted && epoch === this.accountEpoch
      && this.statusValue.connectionState === 'connected'
  }

  private clearPreviewRetryTimer() {
    clearTimeout(this.previewRetryTimer)
    this.previewRetryTimer = undefined
  }

  private resumePreviewRetries(request: Pick<PreviewRequest, 'epoch' | 'connection' | 'account'>) {
    if (this.previewRun || !this.previewActive(request)) return
    this.clearPreviewRetryTimer()
    const now = this.now()
    let next = Infinity
    const entries: DirectoryEntry[] = []
    for (const [id, entry] of this.previewRetries) {
      const row = this.previewFreshness(request.account.profile, entry)
      if (!row || (row.remoteAt !== null && row.remoteAt >= entry.updatedAt)) {
        this.previewRetries.delete(id)
        continue
      }
      if (this.displayReads.has(JSON.stringify([request.account.profile, id, request.epoch]))) continue
      const due = (this.previewAttempts.get(JSON.stringify([request.account.profile, id])) ?? -Infinity) + UI_RETRY
      if (due <= now) entries.push(entry)
      else next = Math.min(next, due)
    }
    if (entries.length) this.schedulePreviews({ ...request, entries }, true)
    else if (next !== Infinity) this.previewRetryTimer = setTimeout(() => {
      this.previewRetryTimer = undefined
      this.resumePreviewRetries(request)
    }, next - now)
  }

  private previewFreshness(profile: string, { id, kind }: DirectoryEntry) {
    // Drafts participate in the visible summary, but cannot confirm the remote directory timestamp.
    return this.one<{ directoryAt: number; remoteAt: number | null }>(`
      SELECT c.directoryAt, (SELECT MAX(at) FROM (${remotePreviews})) AS remoteAt
      FROM dt_conversation c WHERE c.profile=? AND c.id=? AND c.kind=?`, profile, id, kind)
  }

  private async fillPreviews({ account, entries, epoch, connection }: PreviewRequest) {
    const dws = this.dws!
    const inFlight = this.previewInFlight = new Map<string, number>()
    const freshness = (target: DirectoryEntry) => this.previewFreshness(account.profile, target)
    const stale = (row: ReturnType<typeof freshness>) => row && (row.remoteAt === null || row.directoryAt > row.remoteAt)
    const candidates = entries.map(target => ({ target, key: JSON.stringify([account.profile, target.id]),
      readKey: JSON.stringify([account.profile, target.id, epoch]) }))
      .filter(({ target, key, readKey }) => !this.displayReads.has(readKey) &&
        this.canRead(this.previewAttempts, key) && stale(freshness(target)))
      .sort((a, b) => (this.previewAttempts.get(a.key) ?? Number.MIN_SAFE_INTEGER) -
        (this.previewAttempts.get(b.key) ?? Number.MIN_SAFE_INTEGER))
    const pending = candidates.slice(0, 12)
    if (!pending.length) return []
    const signal = AbortSignal.any([this.lifetime.signal, connection, AbortSignal.timeout(30_000)])
    const active = () => !signal.aborted && epoch === this.accountEpoch && this.statusValue.connectionState === 'connected'
    const aborted = Promise.withResolvers<void>()
    const onAbort = () => aborted.resolve()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const workers = Promise.allSettled(Array.from({ length: 3 }, async () => {
        while (pending.length && active()) {
          const { target, key, readKey } = pending.shift()!
          const row = freshness(target)
          if (this.displayReads.has(readKey) || !row || !stale(row) || !this.canRead(this.previewAttempts, key, true)) continue
          // A newer directory version arriving during this read can earn another attempt.
          this.previewRetries.delete(target.id)
          inFlight.set(target.id, row.directoryAt)
          try {
            const [message] = await dws.preview!(account, target, signal)
            if (!message || !active() || this.displayReads.has(readKey)) continue
            const current = freshness(target)
            if (current && stale(current) && message.at >= (current.remoteAt ?? 0)) this.putDisplay(account, target.id, message)
          } catch { /* The list remains usable when individual previews cannot be read. */ }
          finally { inFlight.delete(target.id) }
        }
      }))
      await Promise.race([workers, aborted.promise])
    } finally { signal.removeEventListener('abort', onAbort) }
    return [...pending, ...candidates.slice(12)].map(({ target }) => target)
  }

  private applyDetails(profile: string, target: Pick<Conversation, 'id' | 'kind' | 'peerId'>,
    details: Awaited<ReturnType<NonNullable<Connection['describe']>>>) {
    const { title, members, muted, ...visuals } = details
    this.run(`UPDATE dt_conversation SET title=CASE WHEN ?=id THEN title ELSE ? END,
      members=COALESCE(?,members),muted=COALESCE(?,muted),visuals=json_patch(visuals,?)
      WHERE profile=? AND id=? AND (kind='group' OR peerId IS ?)`,
    title, title, members ?? null, muted === undefined ? null : Number(muted), JSON.stringify(visuals), profile, target.id, target.peerId ?? null)
  }

  private cachedHistoryPeer(profile: string, conversation: string, selfId: string) {
    const history = this.one<{ evidenceType: string | null; peerId: string | null }>(`
      SELECT json_type(visuals,'$.historyPeer') AS evidenceType,
        CASE WHEN json_extract(visuals,'$.historyPeer.selfId')=? THEN json_extract(visuals,'$.historyPeer.peerId') END AS peerId
      FROM dt_conversation WHERE profile=? AND id=?`, selfId, profile, conversation)
    if (history?.evidenceType) return history.peerId ?? undefined

    // Previously loaded windows carry sender provenance on the display rows themselves.
    const senders = this.rows<{ sender: unknown; scope: unknown }>(`
      SELECT DISTINCT json_extract(value,'$.senderOpenDingTalkId') AS sender, json_extract(value,'$.conversation') AS scope
      FROM dt_display_message WHERE profile=? AND conversation=?`, profile, conversation)
    const peers = new Set<string>()
    for (const { sender, scope } of senders) {
      if (typeof sender !== 'string' || !sender || sender.trim() !== sender || (scope !== null && scope !== conversation)) return
      if (sender !== selfId) peers.add(sender)
    }
    if (peers.size === 1) return peers.values().next().value
  }

  async refreshHistory(id: string, expected: string, onlyIfEmpty = false) {
    const account = this.readyAccount(expected)
    const { historyLoaded, ...target } = this.conversation(expected, id)
    const epoch = this.accountEpoch
    const key = JSON.stringify([expected, id, epoch])
    const pending = this.displayReads.get(key)
    if (pending) return pending
    // The automatic open loads a full window once, including when the window is empty.
    const loadHistory = !onlyIfEmpty || !historyLoaded
    const selfId = account.selfOpenDingTalkId
    const describe = this.dws!.describe
    const findPeer = describe && selfId && target.kind === 'dm' && !target.peerId?.trim()
    const peerKey = JSON.stringify([expected, id, selfId])
    let peerId = !loadHistory && findPeer && this.canRead(this.peerAttempts, peerKey)
      ? this.cachedHistoryPeer(expected, id, selfId) : undefined
    if (!loadHistory && !peerId) return { count: 0 }
    const connection = this.watcher!.signal
    const signal = AbortSignal.any([this.lifetime.signal, connection, AbortSignal.timeout(20_000)])
    const active = () => !signal.aborted && epoch === this.accountEpoch && this.statusValue.connectionState === 'connected'
    const read = loadHistory ? this.dws!.recentMessages(account, target, signal, findPeer ? {
      candidate: candidate => { if (candidate !== selfId) peerId = candidate },
    } : undefined) : Promise.resolve([])
    const task = read.then(async messages => {
      signal.throwIfAborted()
      if (!active()) throw conflict()
      if (loadHistory) this.atomic(() => {
        for (const message of messages) this.putDisplay(account, id, message)
        // Keep an explicit null when DWS could not verify the window, so a later read respects that decision.
        this.run(`UPDATE dt_conversation SET historyLoaded=1, visuals=CASE
            WHEN kind='dm' AND (peerId IS NULL OR trim(peerId,char(9,10,13,32,160))='')
            THEN json_set(visuals,'$.historyPeer',json(?)) ELSE visuals END
          WHERE profile=? AND id=?`, peerId ? JSON.stringify({ selfId, peerId }) : 'null', expected, id)
      })
      const candidate = peerId
      if (findPeer && describe && candidate && candidate !== selfId && !this.conversation(expected, id).peerId?.trim() &&
          this.canRead(this.peerAttempts, peerKey, true)) {
        try {
          const details = await describe.call(this.dws, account, { ...target, peerId: candidate }, signal)
          if (active()) this.atomic(() => {
            const update = this.run(`UPDATE dt_conversation SET peerId=?, visuals=json_remove(visuals,'$.historyPeer')
              WHERE profile=? AND id=? AND kind='dm'
              AND (peerId IS NULL OR trim(peerId,char(9,10,13,32,160))='')`, candidate, expected, id)
            if (update.changes) this.applyDetails(expected, { ...target, peerId: candidate }, details)
          })
        } catch { /* A failed identity read leaves direct sends subject to peer_id_required. */ }
      } else if (loadHistory && describe && (target.kind === 'group' || target.peerId)) {
        this.describe(account, target)
      }
      return { count: messages.length }
    }).catch(() => { throw new DingTalkError(503, 'offline') }).finally(() => {
      this.displayReads.delete(key)
      this.resumePreviewRetries({ account, epoch, connection })
    })
    this.displayReads.set(key, task)
    return task
  }

  async avatar(key: string, signal: AbortSignal) {
    const profile = this.profile()
    const epoch = this.accountEpoch
    if (!profile || !this.statusValue.loggedIn) return
    const image = await this.dws?.avatars?.read(profile, key, signal)
    return epoch === this.accountEpoch ? image : undefined
  }

  conversations(search = '') {
    const profile = this.profile()
    if (!profile) return { profile: '', items: [] as Conversation[] }
    const query = search.trim().slice(0, 200)
    const rows = this.rows<Conversation & { mention: number; pin: number; mutedFlag: number | null; memberCount: number | null; visuals: string; summary: string | null }>(`
      SELECT c.id,c.kind,c.title,c.peerId,c.pinned AS pin,c.muted AS mutedFlag,c.members AS memberCount,c.visuals,
        (SELECT COUNT(*) FROM dt_message m WHERE m.profile=c.profile AND m.conversation=c.id AND m.own=0 AND m.seq>c.readSeq) AS unreadCount,
        (SELECT COUNT(*) FROM dt_draft d WHERE d.profile=c.profile AND d.conversation=c.id AND d.state IN (${reviewStates})) AS pendingDraftCount,
        EXISTS(SELECT 1 FROM dt_message m WHERE m.profile=c.profile AND m.conversation=c.id AND m.mentioned=1 AND m.seq>c.readSeq) AS mention,
        MAX(c.directoryAt, COALESCE((SELECT MAX(at) FROM dt_message m WHERE m.profile=c.profile AND m.conversation=c.id),0),
          COALESCE((SELECT MAX(at) FROM dt_display_message h WHERE h.profile=c.profile AND h.conversation=c.id),0),
          COALESCE((SELECT MAX(at) FROM dt_draft d WHERE d.profile=c.profile AND d.conversation=c.id AND d.state IN (${reviewStates})),0)) AS updatedAt,
        (SELECT json_array(at,text) FROM (${preview})) AS summary
      FROM dt_conversation c WHERE c.profile=? AND (?='' OR instr(lower(c.title), lower(?))>0 OR EXISTS
        (SELECT 1 FROM dt_message m WHERE m.profile=c.profile AND m.conversation=c.id AND instr(lower(m.text),lower(?))>0) OR EXISTS
        (SELECT 1 FROM dt_display_message h WHERE h.profile=c.profile AND h.conversation=c.id AND instr(lower(json_extract(h.value,'$.text')),lower(?))>0))
      ORDER BY pin DESC,updatedAt DESC,c.id`, profile, query, query, query, query)
    return { profile, items: rows.map(({ pin, mention, mutedFlag, memberCount, visuals, summary, ...row }) => {
      const [previewAt, preview] = summary ? JSON.parse(summary) as [number, string] : [undefined, '']
      const { avatarUrl, memberAvatars, org, groupTag } = JSON.parse(visuals) as Pick<Conversation, 'avatarUrl' | 'memberAvatars' | 'org' | 'groupTag'>
      return { ...row, previewAt, preview, pinned: !!pin, hasMentionMe: !!mention, org, groupTag,
        avatarUrl: this.dws?.avatars?.has(profile, avatarUrl) ? avatarUrl : undefined,
        memberAvatars: memberAvatars?.filter(path => this.dws?.avatars?.has(profile, path)),
        ...(mutedFlag === null ? {} : { muted: !!mutedFlag }), ...(memberCount === null ? {} : { members: memberCount }) }
    }) }
  }
  mark(id: string, profile: string, pinned?: boolean, read = true) {
    this.requireProfile(profile)
    this.conversation(profile, id)
    if (read) this.run(`UPDATE dt_conversation SET readSeq = COALESCE((SELECT MAX(seq) FROM dt_message WHERE profile = ? AND conversation = ?),0)
      WHERE profile = ? AND id = ?`, profile, id, profile, id)
    if (pinned !== undefined) this.run('UPDATE dt_conversation SET pinned = ? WHERE profile = ? AND id = ?', Number(pinned), profile, id)
    return { updated: true as const }
  }
  messages(id: string, expected: string, before?: number): ChatPage {
    const profile = this.requireProfile(expected)
    this.conversation(profile, id)
    // Display history has its own sequence and never participates in intake deduplication.
    // Negative cursors address it without changing the existing positive archive cursor format.
    const page = this.db.prepare(`
      WITH visible AS (
        SELECT m.seq,m.at,m.value,m.raw,h.value AS display FROM dt_message m LEFT JOIN dt_display_message h
          ON h.profile=m.profile AND h.conversation=m.conversation AND h.id=m.id
          WHERE m.profile = $profile AND m.conversation = $id
        UNION ALL
        SELECT -h.seq,h.at,h.value,NULL,NULL FROM dt_display_message h WHERE profile = $profile AND conversation = $id
          AND NOT EXISTS (SELECT 1 FROM dt_message m WHERE m.profile=h.profile AND m.conversation=h.conversation AND m.id=h.id)
      ), boundary AS (
        SELECT at FROM dt_message WHERE profile = $profile AND conversation = $id AND seq = $before
        UNION ALL
        SELECT at FROM dt_display_message WHERE profile = $profile AND conversation = $id AND seq = -$before
      )
      SELECT seq,value,raw,display FROM visible WHERE $before IS NULL OR (at,seq) < ((SELECT at FROM boundary),$before)
      ORDER BY at DESC,seq DESC LIMIT 61`).all({ profile, id, before: before ?? null }) as { seq: number; value: string; raw: string | null; display: string | null }[]
    const drafts = before === undefined ? this.rows<DraftRow>(`SELECT value, cutoff FROM dt_draft WHERE profile = ? AND conversation = ?
      AND state NOT IN ('sent','dismissed') ORDER BY at`, profile, id).map(row => this.draftValue(row)) : []
    const manualSends = before === undefined ? this.rows<{ clientMsgId: string; state: SendState }>(
      "SELECT clientId AS clientMsgId,state FROM dt_send WHERE profile = ? AND conversation = ? AND draftId IS NULL AND state != 'sent'", profile, id) : []
    const account = this.statusValue.account
    const messages = page.slice(0, 60).reverse().map(({ seq, value, raw, display }) => {
      const message = JSON.parse(value) as ChatMessage
      const metadata = display ? JSON.parse(display) as ChatMessage : undefined
      const open = message.senderOpenDingTalkId || metadata?.senderOpenDingTalkId || (raw ? senderOpenDingTalkId(JSON.parse(raw)) : '')
      const own = !!open && open === account?.selfOpenDingTalkId
      const path = own && account?.avatarUrl || metadata?.senderAvatarUrl || message.senderAvatarUrl
      return { ...message, own, sender: own ? account!.name : message.sender, senderOpenDingTalkId: open || undefined,
        senderAvatarUrl: this.dws?.avatars?.has(profile, path) ? path : undefined,
        readState: metadata?.readState ?? message.readState, aiSent: metadata?.aiSent ?? message.aiSent,
        ...(seq < 0 ? { displayOnly: true as const } : {}) }
    })
    return { profile, conversation: id, messages, drafts,
      earlierCursor: page.length > 60 ? page[59]!.seq : null, manualSends }
  }

  private readyAccount(expected: string) {
    this.requireProfile(expected)
    if (!this.dws || this.statusValue.connectionState !== 'connected') throw new DingTalkError(503, 'offline')
    return this.statusValue.account!
  }
  checkPanel(auth: PanelProof) { this.#approval.session(auth) }
  unlockPanel(origin: string, secret: string) { return this.#approval.unlock(origin, secret) }

  approve(id: string, action: 'draft', input: SendInput, auth: PanelProof): { grant: string }
  approve(id: string, action: 'manual', input: ManualInput, auth: PanelProof): { grant: string }
  approve(id: string, action: 'draft' | 'manual', input: SendInput | ManualInput, auth: PanelProof) {
    const session = this.#approval.session(auth)
    const account = this.readyAccount(input.profile)
    return this.atomic(() => this.#approval.issue(session, action === 'draft'
      ? this.draftSend(account, id, input as SendInput).binding : this.manualSend(account, id, input as ManualInput).binding))
  }

  private outboundReference(profile: string, id: string, replyTo?: string | null) {
    const target = this.conversation(profile, id)
    const source = replyTo?.trim() ? this.message(profile, replyTo) : undefined
    if (source?.conversation === id) return source
    if (target.kind === 'dm' && !target.peerId?.trim()) throw new DingTalkError(400, 'peer_id_required')
    if (replyTo != null) throw missing()
  }

  private draftSend(account: Account, id: string, input: SendInput) {
    const { draft, row: stored } = this.requireDraft(account.profile, id, input.revision)
    if (draft.state !== 'pending_review' && draft.state !== 'stale_pending' && draft.state !== 'send_failed') throw conflict()
    const source = this.outboundReference(account.profile, draft.conversation, draft.replyTo?.trim() ? draft.replyTo : null)
    const replyTo = source?.id ?? null
    const staleNewMsgCount = this.newer(account.profile, draft.conversation, stored.cutoff, source?.at)
    const incomplete = !!this.statusValue.historyIncomplete || this.statusValue.reason === 'catchup_failed'
    if ((draft.staleNewMsgCount || staleNewMsgCount || incomplete) && !input.forceSendIfStale) throw new DingTalkError(409, 'stale')
    const text = textSchema.parse(input.text ?? draft.submittedText ?? draft.text)
    const mode = input.text !== undefined || (!!draft.submittedText && text !== normalizeOutbound(draft.originalText)) ? 'edit' : 'send'
    const binding = JSON.stringify([mode, account.profile, draft.conversation, replyTo, sha256(text), id, draft.revision,
      !!input.forceSendIfStale, staleNewMsgCount, incomplete, input.text !== undefined])
    return { draft, staleNewMsgCount, text, replyTo, binding }
  }

  private manualSend(account: Account, id: string, input: ManualInput) {
    const replyTo = this.outboundReference(account.profile, id, input.replyToMsgId)?.id ?? null
    const text = textSchema.parse(input.text)
    const binding = JSON.stringify(['manual', account.profile, id, replyTo, sha256(text), input.clientMsgId])
    return { text, replyTo, binding }
  }

  send(id: string, input: SendInput, auth: PanelProof, grant?: string) {
    const session = this.#approval.session(auth)
    const account = this.readyAccount(input.profile)
    const row = this.atomic(() => {
      const { draft, staleNewMsgCount, text, replyTo, binding } = this.draftSend(account, id, input)
      this.#approval.consume(session, grant, binding)
      const key = hash('draft-send', account.profile, draft.id, String(draft.revision), text)
      const row = this.claimSend({ key, profile: account.profile, conversation: draft.conversation, clientId: key, draftId: draft.id, text, replyTo })
      this.put({ ...draft, staleNewMsgCount, submittedText: text, state: 'sending' })
      return row
    })
    return this.#deliver(account, row)
  }

  manual(id: string, input: ManualInput, auth: PanelProof, grant?: string) {
    const session = this.#approval.session(auth)
    const account = this.readyAccount(input.profile)
    const row = this.atomic(() => {
      const { text, replyTo, binding } = this.manualSend(account, id, input)
      this.#approval.consume(session, grant, binding)
      const key = hash('manual-send', account.profile, input.clientMsgId)
      const prior = this.one<SendRow>('SELECT * FROM dt_send WHERE key = ?', key)
      if (prior && (normalizeOutbound(prior.text) !== text || prior.conversation !== id || prior.replyTo !== replyTo)) throw conflict()
      if (prior && prior.state !== 'send_failed') return prior
      const unresolved = this.rows<SendRow>(`SELECT * FROM dt_send WHERE profile=? AND conversation=? AND draftId IS NULL
        AND replyTo IS ? AND state='delivery_unknown'`, account.profile, id, replyTo).find(send => normalizeOutbound(send.text) === text)
      if (unresolved) return unresolved
      return this.claimSend({ key, profile: account.profile, conversation: id, clientId: input.clientMsgId,
        draftId: null, text, replyTo })
    })
    return 'claimed' in row ? this.#deliver(account, row) : Promise.resolve({ state: row.state })
  }
  private claimSend(input: Omit<SendRow, 'state' | 'messageId'>): SendRow & { claimed: true } {
    const { key, profile, conversation, clientId, draftId, text, replyTo } = input
    const result = this.run(`INSERT INTO dt_send VALUES(?,?,?,?,?,?,?,'sending',NULL) ON CONFLICT(key) DO UPDATE
      SET state = 'sending', messageId = NULL, text = excluded.text WHERE state = 'send_failed'`, key, profile, conversation, clientId, draftId, text, replyTo)
    if (!result.changes) throw conflict()
    return { ...input, state: 'sending', messageId: null, claimed: true }
  }
  #deliver(account: Account, row: SendRow) {
    const task = this.#submit(account, row).finally(() => { this.sends.delete(task); this.kick() })
    this.sends.add(task)
    return task
  }
  async #submit(account: Account, row: SendRow): Promise<SendResult> {
    const target = this.conversation(row.profile, row.conversation)
    let result: Delivery
    try { result = await this.dws!.send(account, target, row.text, row.key, row.replyTo ?? undefined) }
    catch { result = { state: 'unknown' } }
    return this.atomic(() => {
      const saved = this.one<SendRow>('SELECT * FROM dt_send WHERE key = ?', row.key)!
      if (saved.state === 'sent') return { state: 'sent' }
      if (result.state === 'delivered') {
        this.delivered(account, row, result.id, this.now())
        return { state: 'sent' }
      }
      const state = result.state === 'failed' ? 'send_failed' : 'delivery_unknown'
      this.run('UPDATE dt_send SET state=?,messageId=? WHERE key=?', state, result.id ?? null, row.key)
      if (row.draftId) {
        const stored = this.one<DraftRow>('SELECT value, cutoff FROM dt_draft WHERE id=?', row.draftId)
        if (stored) {
          const draft = this.draftValue(stored)
          this.put({ ...draft, state, staleNewMsgCount: this.newer(row.profile, row.conversation, stored.cutoff,
            row.replyTo ? this.message(row.profile, row.replyTo)?.at : undefined) })
        }
      }
      return { state }
    })
  }
  private delivered(account: Account, row: SendRow, id: string, at: number, raw?: unknown) {
    const stored = row.draftId && this.one<DraftRow>('SELECT value, cutoff FROM dt_draft WHERE id=?', row.draftId)
    const draft = stored ? this.draftValue(stored) : undefined
    const edited = !!draft && draft.originalText !== row.text
    this.run("UPDATE dt_send SET state='sent',messageId=? WHERE key=?", id, row.key)
    this.persistMessage(row.profile, {
      id, conversation: row.conversation, clientMsgId: row.clientId, sender: account.name,
      senderId: account.selfOpenDingTalkId ?? account.userId, senderOpenDingTalkId: account.selfOpenDingTalkId,
      at, text: row.text, own: true, mentioned: false, readState: 'sent',
      ...(row.replyTo ? { replyTo: row.replyTo } : {}), ...(draft ? { draftId: draft.id, edited } : {}),
    }, raw)
    if (draft) {
      const peer = this.conversation(row.profile, row.conversation)
      const source = row.replyTo ? this.message(row.profile, row.replyTo) : undefined
      const jobId = edited && source ? this.enqueue('edited', row.profile, source, peer, draft.revision,
        { originalDraft: draft.originalText, editedText: row.text }, draft.id) : draft.jobId
      this.put({ ...draft, state: 'sent', jobId })
    }
  }

  correct(id: string, expected: string, revision: number, feedback: string) {
    const profile = this.requireProfile(expected)
    const result = this.atomic(() => {
      const { draft } = this.requireDraft(profile, id, revision)
      if (!['pending_review', 'stale_pending', 'send_failed'].includes(draft.state)) throw conflict()
      const source = this.message(profile, draft.replyTo)!
      const jobId = this.enqueue('correction', profile, source, this.conversation(profile, draft.conversation),
        revision, { originalDraft: draft.originalText, correctionFeedback: feedbackSchema.parse(feedback) }, draft.id)
      const updated: Draft = { ...draft, state: 'regenerating', jobId }
      this.put(updated)
      return updated
    })
    this.kick()
    return result
  }
  dismiss(id: string, expected: string, revision: number) {
    const profile = this.requireProfile(expected)
    return this.atomic(() => {
      const { draft } = this.requireDraft(profile, id, revision)
      if (!['pending_review', 'stale_pending', 'send_failed', 'generation_failed', 'generating', 'regenerating'].includes(draft.state)) throw conflict()
      const expiresAt = this.now() + UNDO
      const updated: Draft = { ...draft, revision: revision + 1, state: 'dismissed' }
      this.put(updated)
      this.run('UPDATE dt_draft SET expired=?, previousState=? WHERE id=?', expiresAt, draft.state, id)
      return { revision: updated.revision, expiresAt }
    })
  }
  restore(id: string, expected: string, revision: number) {
    const profile = this.requireProfile(expected)
    const result = this.atomic(() => {
      const { draft, row } = this.requireDraft(profile, id, revision)
      if (draft.state !== 'dismissed') throw conflict()
      if (row.expired === null || this.now() >= row.expired) throw new DingTalkError(409, 'undo_expired')
      const source = this.message(profile, draft.replyTo)
      const newer = this.newer(profile, draft.conversation, row.cutoff, source?.at ?? 0)
      const state = row.previousState === 'pending_review' && newer ? 'stale_pending' : row.previousState ?? 'pending_review'
      const updated: Draft = { ...draft, state, staleNewMsgCount: newer, revision: revision + 1 }
      this.run('UPDATE dt_draft SET expired=NULL,previousState=NULL WHERE id=?', id)
      this.put(updated)
      return updated
    })
    this.kick()
    return result
  }
  regenerate(id: string, expected: string, revision: number) {
    const profile = this.requireProfile(expected)
    const result = this.atomic(() => {
      const { draft } = this.requireDraft(profile, id, revision)
      if (!['pending_review', 'stale_pending', 'generation_failed', 'send_failed'].includes(draft.state)) throw conflict()
      const updated: Draft = { ...draft, state: 'generating', submittedText: undefined, revision: revision + 1 }
      this.put(updated)
      return updated
    })
    this.kick()
    return result
  }

  memoryView(id: string, expected: string): MemoryView {
    const profile = this.requireProfile(expected)
    this.conversation(profile, id)
    const memory = this.memories
    const scope = { account: profile, conversation: id, participants: this.participants(profile, id) }
    return { ...memory.snapshot(scope, 48_000), projections: memory.projections(scope),
      baseDir: memory.root, jobs: this.rows<JobView>(`SELECT id,kind,state,at,version FROM dt_job WHERE profile=? AND conversation=?
        ORDER BY CASE state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, priority DESC, seq DESC LIMIT 50`, profile, id) }
  }
  jobsSummary() {
    const profile = this.profile()
    const counts = profile ? this.rows<{ state: string; count: number }>(
      "SELECT state,COUNT(*) AS count FROM dt_job WHERE profile=? AND state!='committed' GROUP BY state", profile) : []
    return { queued: counts.find(row => row.state === 'queued')?.count ?? 0,
      running: counts.find(row => row.state === 'running')?.count ?? 0, failed: counts.find(row => row.state === 'failed')?.count ?? 0,
      blocked: Math.max(counts.find(row => row.state === 'blocked')?.count ?? 0, profile ? this.memory?.blockedCount(profile) ?? 0 : 0) }
  }
  retry(id: string, expected: string) {
    const profile = this.requireProfile(expected)
    if (!this.run("UPDATE dt_job SET state='queued' WHERE id=? AND profile=? AND state='failed'", id, profile).changes) throw conflict()
    this.kick()
    return { retried: true as const }
  }
  async retryProjection(conversation: string, expected: string, id: string) {
    const profile = this.requireProfile(expected)
    this.conversation(profile, conversation)
    const task = this.memories.retryProjection({ account: profile, conversation }, id, this.lifetime.signal).then(found => {
      if (!found) throw missing()
      this.reconcileProjection(id)
      this.kickDraft()
    }).finally(() => this.projectionRetries.delete(task))
    this.projectionRetries.add(task)
    await task
    return { retried: true as const }
  }

  private reconcileProjection(id: string) {
    const version = this.memories.version(id)
    if (version !== undefined) this.run("UPDATE dt_job SET state='committed',version=? WHERE id=? AND state='blocked'", version, id)
  }

  private reconcileProjections() {
    for (const { id } of this.rows<{ id: string }>("SELECT id FROM dt_job WHERE state='blocked'")) {
      this.reconcileProjection(id)
    }
    this.kickDraft()
  }

  private recoverMemory() {
    return this.recovery ??= this.memories.recover(this.lifetime.signal)
      .then(() => this.reconcileProjections()).finally(() => { this.recovery = undefined })
  }

  private kick() {
    if (!this.enabled || !this.modelJobs || this.lifetime.signal.aborted) return
    if (!this.memoryRun) this.memoryRun = Promise.resolve().then(() => this.drainMemory()).catch(this.report)
      .finally(() => { this.memoryRun = undefined; this.kickDraft() })
    this.kickDraft()
  }
  private kickDraft() {
    if (!this.enabled || !this.modelJobs || this.lifetime.signal.aborted || this.draftRun) return
    this.draftRun = Promise.resolve().then(() => this.drainDrafts()).catch(this.report).finally(() => { this.draftRun = undefined })
  }
  private async drainMemory() {
    while (!this.lifetime.signal.aborted) {
      const job = this.one<JobRow>("SELECT * FROM dt_job WHERE state='queued' ORDER BY priority DESC,seq LIMIT 1")
      if (!job) return
      this.run("UPDATE dt_job SET state='running' WHERE id=?", job.id)
      try {
        const input = JSON.parse(job.input) as MemoryInput
        const source = input.kind === 'observation' ? this.message(input.account, input.sourceId) : undefined
        if (source) Object.assign(input, this.observationContext(input.account, source))
        const version = await this.memories.apply(job.id, input, this.lifetime.signal)
        this.run("UPDATE dt_job SET state='committed',version=? WHERE id=?", version, job.id)
        this.kickDraft()
      } catch (error) {
        this.run('UPDATE dt_job SET state=? WHERE id=?', this.lifetime.signal.aborted ? 'queued'
          : error instanceof ProjectionBlocked ? 'blocked' : 'failed', job.id)
        // Chat/model payloads and validator values stay out of the host log.
        if (!this.lifetime.signal.aborted && !(error instanceof ProjectionBlocked)) this.report(new Error('DingTalk memory job failed'))
      }
      if (this.memory) this.reconcileProjections()
    }
  }
  private newer(profile: string, id: string, cutoff: number, at = 0) {
    return this.one<{ count: number }>('SELECT COUNT(*) AS count FROM dt_message WHERE profile=? AND conversation=? AND own=0 AND seq>? AND at>=?', profile, id, cutoff, at)?.count ?? 0
  }
  private async drainDrafts() {
    while (!this.lifetime.signal.aborted) {
      const row = this.one<DraftRow & { profile: string; correction: string | null }>(`
        SELECT d.value,d.profile,d.cutoff,j.input AS correction FROM dt_draft d
        LEFT JOIN dt_job j ON j.id=json_extract(d.value,'$.jobId')
        WHERE d.state='generating' OR (d.state='regenerating' AND j.state='committed') ORDER BY d.state DESC,d.at LIMIT 1`)
      if (!row) return
      const draft = this.draftValue(row)
      const source = this.message(row.profile, draft.replyTo)
      const context = this.context(row.profile, draft.conversation)
      const participant = this.participants(row.profile, draft.conversation)
      const cutoff = this.one<{ seq: number }>('SELECT COALESCE(MAX(seq),0) AS seq FROM dt_message WHERE profile=? AND conversation=?', row.profile, draft.conversation)?.seq ?? row.cutoff
      const correction = row.correction ? (JSON.parse(row.correction) as MemoryInput).correctionFeedback : undefined
      try {
        const scope = { account: row.profile, conversation: draft.conversation, participants: participant }
        const snapshot = this.snapshotForDraft(scope, row.correction !== null)
        const text = z.object({ text: textSchema }).strict().parse(await this.generate('draft', {
          source, context, memory: snapshot, ...(correction ? { correctionFeedback: correction, originalDraft: draft.originalText } : {}),
        }, this.lifetime.signal)).text
        if (this.lifetime.signal.aborted) return
        this.atomic(() => {
          const current = this.one<DraftRow>('SELECT value,cutoff FROM dt_draft WHERE id=?', draft.id)
          if (!current || this.draftValue(current).revision !== draft.revision || this.draftValue(current).state !== draft.state) return
          const staleNewMsgCount = this.newer(row.profile, draft.conversation, cutoff, source?.at)
          const memorySources = [snapshot.memoryMd ? 'memory.md' : '', snapshot.peopleMd ? 'people.md' : '', ...snapshot.notes.map(note => note.path)].filter(Boolean)
          this.put({ ...draft, at: this.now(), state: staleNewMsgCount ? 'stale_pending' : 'pending_review', staleNewMsgCount,
            revision: draft.state === 'regenerating' ? draft.revision + 1 : draft.revision, text, originalText: text, submittedText: undefined,
            memory: { version: snapshot.version, sources: memorySources, sourceIds: snapshot.sourceIds } })
          this.run('UPDATE dt_draft SET cutoff=? WHERE id=?', cutoff, draft.id)
        })
      } catch {
        if (this.lifetime.signal.aborted) return
        const current = this.one<DraftRow>('SELECT value,cutoff FROM dt_draft WHERE id=?', draft.id)
        if (current && this.draftValue(current).revision === draft.revision && this.draftValue(current).state === draft.state) {
          this.put({ ...draft, state: 'generation_failed' })
        }
      }
    }
  }
  private snapshotForDraft(scope: Parameters<Memory['snapshot']>[0], requireCommitted: boolean) {
    try { return this.memories.snapshot(scope, 9000) }
    catch (error) {
      if (requireCommitted) throw error
      return { version: 0, memoryMd: '', peopleMd: '', notes: [], sourceIds: [] }
    }
  }
  async idle() { await Promise.allSettled([this.memoryRun, this.draftRun, this.recovery, ...this.projectionRetries]); await this.draftRun }
  stop() { return this.stopping ??= this.shutdown() }
  private async shutdown() {
    this.enabled = false
    this.invalidateAccountReads()
    this.lifetime.abort()
    await Promise.allSettled([this.listening, this.memoryRun, this.draftRun, this.recovery, this.previewRun, ...this.projectionRetries,
      ...this.sends, ...this.directories.values(), ...this.displayReads.values(), ...[...this.descriptions.values()].map(value => value.task)])
    this.memory?.close()
  }
}
