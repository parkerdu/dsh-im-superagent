import type { BrainMemoryPort } from '../brain/memory-port.ts'
import type { ReviewScope } from './review-policy.ts'
import { ArchiveStore, conflict, hash, type SendRow, type DraftRow } from './archive-store.ts'
import { ImError } from './errors.ts'
import type { Account, Draft } from './types.ts'
import { z } from 'zod'
import { normalizeOutbound } from './text.ts'
import { OutboundGate, sourceUrls, type GateDecision } from './outbound-gate.ts'
import { AutoRelease } from './auto-release.ts'
import { sha256, type PanelProof } from './approval.ts'
import type { Delivery } from './adapter.ts'
import type { ManualInput, SendInput, SendResult } from './types.ts'
const UNDO = 5000
const inputText = z.string().max(24_000).refine(value => !value.includes('\0'))
const textSchema = inputText.transform(normalizeOutbound).refine(value => !!value.trim())
const feedbackSchema = inputText.refine(value => !!value.trim())

/** Claims revisions and grants synchronously before invoking the only delivery transport. */
export class ReviewService {
  readonly gate: OutboundGate
  readonly releases: AutoRelease
  constructor(private readonly store: ArchiveStore, memory: BrainMemoryPort, private readonly kick: () => void,
    digest?: string, timeoutMs?: number) {
    this.gate = new OutboundGate(() => this.releases.mode(), memory, store.now, digest, timeoutMs)
    this.releases = new AutoRelease(store, this.gate)
  }
  private readonly sends = new Set<Promise<SendResult>>()
  checkPanel(auth: PanelProof) { this.gate.approval.session(auth) }

  approve(id: string, action: 'draft', input: SendInput, auth: PanelProof): { grant: string }
  approve(id: string, action: 'manual', input: ManualInput, auth: PanelProof): { grant: string }
  approve(id: string, action: 'draft' | 'manual', input: SendInput | ManualInput, auth: PanelProof) {
    const session = this.gate.approval.session(auth)
    const account = this.store.readyAccount(input.profile)
    if (action === 'manual') return this.gate.issueGrant(session, this.manualSend(account, id, input as ManualInput).binding)
    return this.issueDraft(account, session, this.draftSend(account, id, input as SendInput))
  }

  private issueDraft(account: Account, session: string, candidate: ReturnType<ReviewService['draftSend']>, review?: GateDecision) {
    const { draft, text, binding } = candidate
    if (this.reviewing.has(draft.id)) throw conflict()
    const check = review && !review.ok ? review : this.inspect(account.profile, draft, text)
    if (!check.ok) {
      this.store.put({ ...draft, state: 'blocked_for_review', gateIssues: check.issues })
      throw new ImError(409, 'blocked_for_review')
    }
    return this.gate.issueGrant(session, binding)
  }

  async approveDraft(id: string, input: SendInput, auth: PanelProof) {
    this.checkPanel(auth)
    const before = this.draftSend(this.store.readyAccount(input.profile), id, input)
    const review = await this.reviewDraft(input.profile, before.draft, before.text)
    this.store.lifetime.signal.throwIfAborted()
    const session = this.gate.approval.session(auth)
    const account = this.store.readyAccount(input.profile)
    const current = this.draftSend(account, id, input)
    if (before.binding !== current.binding) throw conflict()
    return this.issueDraft(account, session, current, review)
  }

  private outboundReference(profile: string, id: string, replyTo?: string | null) {
    const target = this.store.conversation(profile, id)
    const source = replyTo?.trim() ? this.store.message(profile, replyTo) : undefined
    if (source?.conversation === id) return source
    if (target.kind === 'dm' && !target.peerId?.trim()) throw new ImError(400, 'peer_id_required')
    if (replyTo != null) throw new ImError(409, 'blocked_for_review')
  }

  private scope(profile: string, conversation: string, replyTo?: string): ReviewScope {
    const source = replyTo ? this.store.message(profile, replyTo) : undefined
    const group = this.store.conversation(profile, conversation).kind === 'group'
    return { profile, conversation, category: group ? 'group' : replyTo ? 'dm-reply' : 'proactive-dm',
      sender: source?.sender, senderId: source?.senderId }
  }

  async reviewDraft(profile: string, draft: Draft, text: string) {
    return this.gate.review(text, this.scope(profile, draft.conversation, draft.replyTo))
  }

  inspect(profile: string, draft: Draft, text: string) {
    const source = this.store.message(profile, draft.replyTo ?? '')
    const anchored = !!source && !source.own && source.conversation === draft.conversation &&
      hash(profile, source.id) === draft.id && !this.store.blocked(profile, draft.conversation)
    return this.gate.verifyContent(text, sourceUrls(source?.text ?? ''), this.scope(profile, draft.conversation, draft.replyTo), anchored)
  }

  private draftSend(account: Account, id: string, input: SendInput) {
    const { draft, row: stored } = this.store.requireDraft(account.profile, id, input.revision)
    if (draft.state !== 'pending_review' && draft.state !== 'stale_pending' && draft.state !== 'send_failed' &&
      draft.state !== 'blocked_for_review') throw conflict()
    const source = this.store.message(account.profile, draft.replyTo ?? '')
    if (!source && !draft.replyTo) this.outboundReference(account.profile, draft.conversation)
    const text = textSchema.parse(input.text ?? draft.submittedText ?? draft.text)
    const replyTo = source?.id ?? null
    const staleNewMsgCount = this.store.newer(account.profile, draft.conversation, stored.cutoff, source?.at)
    const incomplete = !!this.store.statusValue.historyIncomplete || this.store.statusValue.reason === 'catchup_failed'
    if ((draft.staleNewMsgCount || staleNewMsgCount || incomplete) && !input.forceSendIfStale) throw new ImError(409, 'stale')
    const mode = input.text !== undefined || (!!draft.submittedText && text !== normalizeOutbound(draft.originalText)) ? 'edit' : 'send'
    const binding = JSON.stringify([mode, account.profile, draft.conversation, replyTo, sha256(text), id, draft.revision,
      !!input.forceSendIfStale, staleNewMsgCount, incomplete, input.text !== undefined])
    return { draft, staleNewMsgCount, text, replyTo, binding }
  }

  private manualSend(account: Account, id: string, input: ManualInput) {
    const source = this.outboundReference(account.profile, id, input.replyToMsgId)
    const replyTo = source?.id ?? null
    const text = textSchema.parse(input.text)
    const evidence = source ? sourceUrls(source.text)
      : this.store.context(account.profile, id).filter(item => !item.own).flatMap(item => sourceUrls(item.text))
    if (!this.gate.verifyContent(text, evidence, this.scope(account.profile, id, source?.id), !this.store.blocked(account.profile, id)).ok)
      throw new ImError(409, 'blocked_for_review')
    const peer = replyTo ? null : this.store.conversation(account.profile, id).peerId
    const binding = JSON.stringify(['manual', account.profile, id, peer, replyTo, sha256(text), input.clientMsgId])
    return { text, replyTo, binding }
  }

  async releaseNew(profile: string, draft: Draft) {
    const release = this.releases.take(profile, draft.conversation, draft.id)
    if (!release || draft.revision !== 1 || draft.state !== 'pending_review' || draft.jobId) return
    const input = { profile, revision: draft.revision }
    try {
      const account = this.store.readyAccount(profile)
      const { binding } = this.draftSend(account, draft.id, input)
      const { grant } = this.gate.issueGrant(release.session, binding)
      return await this.submitDraft(draft.id, input, release.session, grant, release.active)
    } catch {
      // Connection, session, stale or policy failure leaves the draft for manual review.
      return
    }
  }

  deliverDraft(id: string, input: SendInput, auth: PanelProof, grant?: string) {
    return this.submitDraft(id, input, this.gate.approval.session(auth), grant)
  }
  private readonly reviewing = new Set<string>()
  private submitDraft(id: string, input: SendInput, session: string, grant?: string, releaseActive?: () => boolean) {
    const account = this.store.readyAccount(input.profile)
    const candidate = this.draftSend(account, id, input)
    this.gate.assertNormal()
    this.gate.approval.validate(session, grant, candidate.binding)
    if (this.reviewing.has(id)) throw conflict()
    this.reviewing.add(id)
    const task = this.reviewDraft(account.profile, candidate.draft, candidate.text).then(review => {
      this.store.lifetime.signal.throwIfAborted()
      const current = this.store.readyAccount(input.profile)
      const row = this.store.atomic(() => {
        const { draft, staleNewMsgCount, text, replyTo, binding } = this.draftSend(current, id, input)
        if (releaseActive && !releaseActive()) throw conflict()
        this.gate.authorizeAndConsume(session, grant, binding)
        const decision = review.ok ? this.inspect(current.profile, draft, text) : review
        if (!decision.ok) {
          this.store.put({ ...draft, state: 'blocked_for_review', gateIssues: decision.issues })
          return
        }
        const key = hash('draft-send', current.profile, draft.id, String(draft.revision), text)
        const claimed = this.claimSend({ key, profile: current.profile, conversation: draft.conversation, clientId: key, draftId: draft.id, text, replyTo })
        this.store.put({ ...draft, autoReleased: !!releaseActive, staleNewMsgCount, submittedText: text, state: 'sending' })
        return claimed
      })
      // Commit the refusal before surfacing 409. Never hold a SQLite transaction over an await.
      if (!row) throw new ImError(409, 'blocked_for_review')
      return this.#deliver(current, row)
    }).finally(() => { this.reviewing.delete(id); this.sends.delete(task) })
    this.sends.add(task)
    return task
  }

  manual(id: string, input: ManualInput, auth: PanelProof, grant?: string) {
    const session = this.gate.approval.session(auth)
    const account = this.store.readyAccount(input.profile)
    const row = this.store.atomic(() => {
      const { text, replyTo, binding } = this.manualSend(account, id, input)
      this.gate.authorizeAndConsume(session, grant, binding)
      const key = hash('manual-send', account.profile, input.clientMsgId)
      const prior = this.store.one<SendRow>('SELECT * FROM dt_send WHERE key = ?', key)
      if (prior && (normalizeOutbound(prior.text) !== text || prior.conversation !== id || prior.replyTo !== replyTo)) throw conflict()
      if (prior && prior.state !== 'send_failed') return prior
      const unresolved = this.store.rows<SendRow>(`SELECT * FROM dt_send WHERE profile=? AND conversation=? AND draftId IS NULL
        AND replyTo IS ? AND state='delivery_unknown'`, account.profile, id, replyTo).find(send => normalizeOutbound(send.text) === text)
      if (unresolved) return unresolved
      return this.claimSend({ key, profile: account.profile, conversation: id, clientId: input.clientMsgId,
        draftId: null, text, replyTo })
    })
    return 'claimed' in row ? this.#deliver(account, row) : Promise.resolve({ state: row.state })
  }
  private claimSend(input: Omit<SendRow, 'state' | 'messageId'>): SendRow & { claimed: true } {
    const { key, profile, conversation, clientId, draftId, text, replyTo } = input
    const result = this.store.run(`INSERT INTO dt_send VALUES(?,?,?,?,?,?,?,'sending',NULL) ON CONFLICT(key) DO UPDATE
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
    const target = this.store.conversation(row.profile, row.conversation)
    let result: Delivery
    try { result = await this.store.adapter!.send(account, target, row.text, row.key, row.replyTo ?? undefined) }
    catch { result = { state: 'unknown' } }
    return this.store.atomic(() => {
      const saved = this.store.one<SendRow>('SELECT * FROM dt_send WHERE key = ?', row.key)!
      if (saved.state === 'sent') return { state: 'sent' }
      if (result.state === 'delivered') {
        this.delivered(account, row, result.id, this.store.now())
        return { state: 'sent' }
      }
      const state = result.state === 'failed' ? 'send_failed' : 'delivery_unknown'
      this.store.run('UPDATE dt_send SET state=?,messageId=? WHERE key=?', state, result.id ?? null, row.key)
      if (row.draftId) {
        const stored = this.store.one<DraftRow>('SELECT value, cutoff FROM dt_draft WHERE id=?', row.draftId)
        if (stored) {
          const draft = this.store.draftValue(stored)
          this.store.put({ ...draft, state, staleNewMsgCount: this.store.newer(row.profile, row.conversation, stored.cutoff,
            row.replyTo ? this.store.message(row.profile, row.replyTo)?.at : undefined) })
        }
      }
      return { state }
    })
  }
  delivered(account: Account, row: SendRow, id: string, at: number, raw?: unknown) {
    const stored = row.draftId && this.store.one<DraftRow>('SELECT value, cutoff FROM dt_draft WHERE id=?', row.draftId)
    const draft = stored ? this.store.draftValue(stored) : undefined
    const edited = !!draft && draft.originalText !== row.text
    this.store.run("UPDATE dt_send SET state='sent',messageId=? WHERE key=?", id, row.key)
    const message = {
      id, conversation: row.conversation, clientMsgId: row.clientId, sender: account.name,
      senderId: this.store.identity.self(account) ?? account.userId, ...this.store.identity.provenance(this.store.identity.self(account)),
      at, text: row.text, own: true, mentioned: false, readState: 'sent',
      ...(row.replyTo ? { replyTo: row.replyTo } : {}), ...(draft ? { draftId: draft.id, edited } : {}),
    } as const
    this.store.persistMessage(row.profile, message, raw)
    if (!draft && !row.draftId) this.store.externalReply(row.profile, message)
    if (draft) {
      const peer = this.store.conversation(row.profile, row.conversation)
      const source = row.replyTo ? this.store.message(row.profile, row.replyTo) : undefined
      const jobId = !draft.autoReleased && source ? this.store.enqueue(edited ? 'edited' : 'approved', row.profile, source, peer, draft.revision,
        { originalDraft: draft.originalText, editedText: row.text }, draft.id) : draft.jobId
      this.store.put({ ...draft, state: 'sent', jobId })
    }
  }

  correct(id: string, expected: string, revision: number, feedback: string) {
    const profile = this.store.requireProfile(expected)
    const result = this.store.atomic(() => {
      const { draft } = this.store.requireDraft(profile, id, revision)
      if (!['pending_review', 'stale_pending', 'blocked_for_review', 'ask_owner', 'send_failed'].includes(draft.state)) throw conflict()
      const source = this.store.message(profile, draft.replyTo)!
      const jobId = this.store.enqueue('correction', profile, source, this.store.conversation(profile, draft.conversation),
        revision, { originalDraft: draft.originalText, correctionFeedback: feedbackSchema.parse(feedback) }, draft.id)
      const updated: Draft = { ...draft, state: 'regenerating', draftError: undefined, jobId }
      this.store.put(updated)
      return updated
    })
    this.kick()
    return result
  }
  dismiss(id: string, expected: string, revision: number, reason?: string) {
    const profile = this.store.requireProfile(expected)
    const result = this.store.atomic(() => {
      const { draft } = this.store.requireDraft(profile, id, revision)
      if (!['pending_review', 'stale_pending', 'blocked_for_review', 'ask_owner', 'send_failed', 'generation_failed', 'generating', 'regenerating', 'deferred'].includes(draft.state)) throw conflict()
      const expiresAt = this.store.now() + UNDO
      const source = this.store.message(profile, draft.replyTo)
      if (source && draft.state !== 'generating') this.store.enqueue('dismissed', profile, source,
        this.store.conversation(profile, draft.conversation), revision, { originalDraft: draft.originalText, reason: reason?.trim() }, draft.id)
      const updated: Draft = { ...draft, revision: revision + 1, state: 'dismissed' }
      this.store.put(updated)
      this.store.run('UPDATE dt_draft SET expired=?, previousState=? WHERE id=?', expiresAt, draft.state, id)
      return { revision: updated.revision, expiresAt }
    })
    this.kick()
    return result
  }
  restore(id: string, expected: string, revision: number) {
    const profile = this.store.requireProfile(expected)
    const result = this.store.atomic(() => {
      const { draft, row } = this.store.requireDraft(profile, id, revision)
      if (draft.state !== 'dismissed') throw conflict()
      if (row.expired === null || this.store.now() >= row.expired) throw new ImError(409, 'undo_expired')
      const source = this.store.message(profile, draft.replyTo)
      const newer = this.store.newer(profile, draft.conversation, row.cutoff, source?.at ?? 0)
      const state = row.previousState === 'pending_review' && newer ? 'stale_pending' : row.previousState ?? 'pending_review'
      const updated: Draft = { ...draft, state, staleNewMsgCount: newer, revision: revision + 1 }
      this.store.run('UPDATE dt_draft SET expired=NULL,previousState=NULL WHERE id=?', id)
      this.store.put(updated)
      return updated
    })
    this.kick()
    return result
  }
  regenerate(id: string, expected: string, revision: number) {
    const profile = this.store.requireProfile(expected)
    const result = this.store.atomic(() => {
      const { draft } = this.store.requireDraft(profile, id, revision)
      if (!['pending_review', 'stale_pending', 'blocked_for_review', 'ask_owner', 'generation_failed', 'send_failed'].includes(draft.state)) throw conflict()
      const cleared = draft.state === 'generation_failed' ? { text: '', originalText: '' } : {}
      const updated: Draft = {
        ...draft, ...cleared, state: 'generating', draftError: undefined, gateIssues: undefined, retryAt: undefined, submittedText: undefined, revision: revision + 1,
      }
      this.store.put(updated)
      return updated
    })
    this.kick()
    return result
  }

  async idle() { await Promise.allSettled(this.sends) }
}
