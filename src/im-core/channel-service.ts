import { GroupCreateFSM } from './group-create-fsm.ts'
import type { DatabaseSync } from 'node:sqlite'
import { ArchiveStore, conflict, hash, reviewStates, type DraftRow, type SendRow } from './archive-store.ts'
import type { Account, Draft } from './types.ts'
import type { ChannelAdapter, IdentityResolver, Incoming } from './adapter.ts'
import { ReviewService } from './review-service.ts'
import { PreviewScheduler } from './preview-scheduler.ts'
import { StreamSupervisor } from './stream-supervisor.ts'
import { DraftQueue } from './draft-queue.ts'
import type { BrainPort } from '../brain/orchestrator-port.ts'
import type { BrainMemoryPort } from '../brain/memory-port.ts'

/** Coordinates intake, previews, draft jobs and review for one registered adapter. */
export class ChannelService {
  readonly groups: GroupCreateFSM
  private readonly store: ArchiveStore
  private readonly streams: StreamSupervisor
  private readonly previews: PreviewScheduler
  private readonly review: ReviewService
  private readonly jobs: DraftQueue
  private stopping?: Promise<void>

  constructor(db: DatabaseSync, atomic: <T>(work: () => T) => T, adapter: ChannelAdapter | undefined,
    identity: IdentityResolver, readonly brain: BrainPort, readonly memories: BrainMemoryPort,
    now: () => number, reconnectMs: number, report: (error: unknown) => void, selectedProfile?: string,
    expected?: boolean, digest?: string, catchupRetryMs = 10_000, modelJobs = true, reviewTimeoutMs?: number) {
    this.store = new ArchiveStore(db, atomic, adapter, identity, now, report, selectedProfile, expected)
    memories.bindAccount(this.store.profile())
    this.previews = new PreviewScheduler(this.store)
    this.streams = new StreamSupervisor(this.store, this.previews, this.ingest.bind(this),
      profile => memories.bindAccount(profile), reconnectMs, catchupRetryMs)
    this.review = new ReviewService(this.store, memories, () => this.jobs.kick(), digest, reviewTimeoutMs)
    this.groups = new GroupCreateFSM(this.store, this.review)
    this.jobs = new DraftQueue(this.store, brain, memories, modelJobs, this.review)
    this.pending = this.store.pending.bind(this.store)
    this.conversations = this.store.conversations.bind(this.store)
    this.mark = this.store.mark.bind(this.store)
    this.messages = this.store.messages.bind(this.store)
    this.status = this.streams.status.bind(this.streams)
    this.checkLogin = this.streams.checkLogin.bind(this.streams)
    this.refresh = this.streams.refresh.bind(this.streams)
    this.refreshDirectory = this.previews.refreshDirectory.bind(this.previews)
    this.refreshHistory = this.previews.refreshHistory.bind(this.previews)
    this.avatar = this.previews.avatar.bind(this.previews)
    this.media = this.previews.media.bind(this.previews)
    this.checkPanel = this.review.checkPanel.bind(this.review)
    this.approve = this.review.approve.bind(this.review)
    this.manual = this.review.manual.bind(this.review)
    this.correct = this.review.correct.bind(this.review)
    this.dismiss = this.review.dismiss.bind(this.review)
    this.restore = this.review.restore.bind(this.review)
    this.regenerate = this.review.regenerate.bind(this.review)
    this.memoryView = this.jobs.memoryView.bind(this.jobs)
    this.jobsSummary = this.jobs.jobsSummary.bind(this.jobs)
    this.retry = this.jobs.retry.bind(this.jobs)
    this.retryProjection = this.jobs.retryProjection.bind(this.jobs)
    this.idle = this.jobs.idle.bind(this.jobs)
  }
  readonly pending
  readonly conversations
  readonly mark
  readonly messages
  readonly status
  readonly checkLogin
  readonly refresh
  readonly refreshDirectory
  readonly refreshHistory
  readonly avatar
  readonly media
  readonly checkPanel
  readonly approve
  approveDraft(...args: Parameters<ReviewService['approveDraft']>) { return this.review.approveDraft(...args) }
  send(...args: Parameters<ReviewService['deliverDraft']>) { return this.review.deliverDraft(...args) }
  readonly manual
  readonly correct
  readonly dismiss
  readonly restore
  readonly regenerate
  readonly memoryView
  readonly jobsSummary
  readonly retry
  readonly retryProjection
  readonly idle

  async revise(
    id: string,
    profile: string,
    revision: number,
    feedback: string,
    options: { clueOnly?: boolean; action?: 'once' | 'memory' | 'soul_proposal'; topic?: string; topicDetail?: string; baseRevision?: number } = {},
  ) {
    this.store.requireProfile(profile)
    const { draft } = this.store.requireDraft(profile, id, revision)
    const source = this.store.message(profile, draft.replyTo)
    if (!source || !['pending_review','stale_pending','send_failed','ask_owner','blocked_for_review'].includes(draft.state)) throw conflict()
    const action = options.clueOnly ? 'once' : (options.action ?? 'memory')
    const routing = await this.memories.submitCorrection({
      draftId: id,
      feedback,
      action,
      topic: options.topic,
      topicDetail: options.topicDetail,
      baseRevision: options.baseRevision,
    })
    const current = this.store.requireDraft(profile, id, revision).draft
    if (current.state !== draft.state) throw conflict()
    const updated: Draft = { ...current, state: 'generating', draftError: undefined, revision: revision + 1, ownerClue: feedback, submittedText: undefined }
    this.store.put(updated)
    this.jobs.kick()
    return { ...routing, draft: updated }
  }
  get releases() { return this.review.releases }
  replies() { return this.store.replies() }
  filters(bot?: boolean, service?: boolean) {
    return { filterEnterpriseBots: this.store.filter('bot', bot), filterServiceAccounts: this.store.filter('service', service) }
  }
  blocked() { return this.store.blockedList(this.store.profile() ?? '') }
  block(profile: string, id: string, blocked: boolean) {
    this.store.requireProfile(profile)
    this.store.block(profile, id, blocked ? 'manual' : undefined)
    return { blocked }
  }

  start() {
    if (this.jobs.enabled || this.store.lifetime.signal.aborted) return
    this.jobs.enabled = true
    this.memories.startMaintenance(this.store.report)
    if (this.memories.exists()) void this.jobs.recoverMemory().catch(() => this.store.report(new Error('Memory recovery failed')))
    this.jobs.kick()
    this.streams.listen(this.store.statusValue.loggedIn)
  }
  ingest(account: Account, item: Incoming, live = false): boolean {
    const { profile } = account
    const { conversation, message, raw } = item
    if (message.conversation !== conversation.id) return false
    if (message.displayOnly) {
      this.store.putDisplay(account, conversation.id, message)
      return false
    }
    const persisted = this.store.atomic(() => {
      const sent = this.store.one<SendRow>(`SELECT * FROM dt_send WHERE profile = ? AND conversation = ?
        AND (clientId = ? OR key = ? OR messageId = ?) LIMIT 1`,
      profile, conversation.id, message.clientMsgId ?? null, message.clientMsgId ?? null, message.id)
      if (sent) {
        if (sent.state === 'sent') return false
        this.review.delivered(account, sent, message.id, message.at, raw)
        return true
      }
      if (conversation.kind === 'group' && !message.mentioned && !item.outbound && !message.own) return false
      if (message.threadId) this.store.run('INSERT OR IGNORE INTO dt_thread VALUES (?, ?, ?)', profile, conversation.id, message.threadId)
      if (item.outbound || message.own) {
        if (this.store.identity.sender(message) && this.store.identity.sender(message) === this.store.identity.self(account) &&
          this.store.one('SELECT 1 FROM dt_conversation WHERE profile=? AND id=? AND kind=?', profile, conversation.id, conversation.kind)) {
          this.store.putDisplay(account, conversation.id, message)
          this.store.externalReply(profile, message)
        }
        return false
      }
      const contact = conversation.kind === 'group' ? message.senderId : conversation.id
      if (this.store.suppress(profile, contact, item.accountType) || this.store.blocked(profile, conversation.id)) return false
      const storedPeer = conversation.kind === 'dm'
        ? this.store.one<{ peerId: string | null }>('SELECT peerId FROM dt_conversation WHERE profile = ? AND id = ?', profile, conversation.id)?.peerId
        : null
      this.store.run(`INSERT INTO dt_conversation(profile,id,kind,title,peerId) VALUES(?,?,?,?,?)
        ON CONFLICT(profile,id) DO UPDATE SET directoryOnly = 0,
          title = CASE WHEN excluded.title = excluded.id THEN title ELSE excluded.title END,
          peerId = COALESCE(excluded.peerId, peerId)`,
      profile, conversation.id, conversation.kind, conversation.title, storedPeer?.trim() ? storedPeer : conversation.peerId?.trim() || null)
      const inserted = this.store.persistMessage(profile, message, raw)
      if (!inserted.changes) return false
      const sequence = Number(inserted.lastInsertRowid)
      this.store.run('UPDATE dt_profile SET lastEvent = MAX(COALESCE(lastEvent, 0), ?) WHERE profile = ?', this.store.now(), profile)
      if (this.store.statusValue.account?.profile === profile) this.store.statusValue = { ...this.store.statusValue, lastEventAt: this.store.now() }
      for (const row of this.store.rows<DraftRow>(`SELECT value, cutoff FROM dt_draft WHERE profile = ? AND conversation = ? AND state IN (${reviewStates})`, profile, conversation.id)) {
        const draft = this.store.draftValue(row)
        if (sequence > row.cutoff && message.at >= (this.store.message(profile, draft.replyTo)?.at ?? 0)) {
          this.store.put({ ...draft, state: draft.state === 'pending_review' ? 'stale_pending' : draft.state, staleNewMsgCount: draft.staleNewMsgCount + 1 })
        }
      }
      this.store.enqueue('observation', profile, message, conversation, 0)
      const draft: Draft = { id: hash(profile, message.id), conversation: conversation.id, replyTo: message.id, revision: 1, state: 'generating',
        text: '', originalText: '', at: message.at, staleNewMsgCount: 0 }
      this.store.run('INSERT INTO dt_draft(id,profile,conversation,state,at,cutoff,value) VALUES(?,?,?,?,?,?,?)',
        draft.id, profile, conversation.id, draft.state, draft.at, sequence, JSON.stringify(draft))
      if (live) this.releases.admit(profile, conversation.id, draft.id, message.at)
      return true
    })
    this.jobs.kick()
    if (conversation.kind === 'group' && !message.own && this.store.message(profile, message.id)) this.previews.describe(account, conversation)
    return persisted
  }

  stop() { return this.stopping ??= this.shutdown() }
  private async shutdown() {
    this.jobs.enabled = false
    this.previews.invalidateAccountReads()
    this.store.lifetime.abort()
    await Promise.allSettled([this.streams.idle(), this.jobs.idle(), this.previews.idle(), this.review.idle()])
    await this.memories.stopMaintenance()
    this.memories.close()
  }
}
