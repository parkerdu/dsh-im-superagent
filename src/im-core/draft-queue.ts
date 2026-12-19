import { draftMedia } from './draft-images.ts'
import { ArchiveStore, conflict, missing, type DraftRow } from './archive-store.ts'
import type { ReviewService } from './review-service.ts'
import type { Draft } from './types.ts'
import { z } from 'zod'
import { normalizeOutbound } from './text.ts'
import type { JobView, MemoryView } from './types.ts'
import { ProjectionBlocked, type BrainMemoryPort, type MemoryInput } from '../brain/memory-port.ts'
import type { BrainPort } from '../brain/orchestrator-port.ts'
const inputText = z.string().max(24_000).refine(value => !value.includes('\0'))
const textSchema = inputText.transform(normalizeOutbound).refine(value => !!value.trim())
interface JobRow extends JobView { input: string; draftId: string | null }

/** Drains durable memory and generation jobs without exposing executor state to a channel. */
export class DraftQueue {
  constructor(private readonly store: ArchiveStore, private readonly brain: BrainPort, private readonly memories: BrainMemoryPort,
    private readonly modelJobs: boolean, private readonly review: ReviewService) {
    store.lifetime.signal.addEventListener('abort', () => clearTimeout(this.wake), { once: true })
  }
  private wake?: ReturnType<typeof setTimeout>
  private scheduleDeferred() {
    clearTimeout(this.wake)
    if (this.store.lifetime.signal.aborted) return
    const next = this.store.one<{ at: number | null }>(
      "SELECT MIN(json_extract(value,'$.retryAt')) AS at FROM dt_draft WHERE state='deferred'")?.at
    if (next) this.wake = setTimeout(() => this.kickDraft(), Math.max(1, next - this.store.now()))
  }
  enabled = false
  private memoryRun?: Promise<void>
  private recovery?: Promise<void>
  private readonly projectionRetries = new Set<Promise<void>>()
  private draftRun?: Promise<void>
  memoryView(id: string, expected: string): MemoryView {
    const profile = this.store.requireProfile(expected)
    this.store.conversation(profile, id)
    const memory = this.memories
    const scope = { account: profile, conversation: id, participants: this.store.participants(profile, id) }
    return { ...memory.snapshot(scope, 48_000), projections: memory.projections(scope),
      baseDir: memory.root, jobs: this.store.rows<JobView>(`SELECT id,kind,state,at,version FROM dt_job WHERE profile=? AND conversation=?
        ORDER BY CASE state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, priority DESC, seq DESC LIMIT 50`, profile, id) }
  }
  jobsSummary() {
    const profile = this.store.profile()
    const counts = profile ? this.store.rows<{ state: string; count: number }>(
      "SELECT state,COUNT(*) AS count FROM dt_job WHERE profile=? AND state!='committed' GROUP BY state", profile) : []
    return { queued: counts.find(row => row.state === 'queued')?.count ?? 0,
      running: counts.find(row => row.state === 'running')?.count ?? 0, failed: counts.find(row => row.state === 'failed')?.count ?? 0,
      blocked: Math.max(counts.find(row => row.state === 'blocked')?.count ?? 0, profile ? this.memories.blockedCount(profile) ?? 0 : 0) }
  }
  retry(id: string, expected: string) {
    const profile = this.store.requireProfile(expected)
    if (!this.store.run("UPDATE dt_job SET state='queued' WHERE id=? AND profile=? AND state='failed'", id, profile).changes) throw conflict()
    this.kick()
    return { retried: true as const }
  }
  async retryProjection(conversation: string, expected: string, id: string) {
    const profile = this.store.requireProfile(expected)
    this.store.conversation(profile, conversation)
    const task = this.memories.retryProjection({ account: profile, conversation }, id, this.store.lifetime.signal).then(found => {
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
    if (version !== undefined) this.store.run("UPDATE dt_job SET state='committed',version=? WHERE id=? AND state='blocked'", version, id)
  }

  private reconcileProjections() {
    for (const { id } of this.store.rows<{ id: string }>("SELECT id FROM dt_job WHERE state='blocked'")) {
      this.reconcileProjection(id)
    }
    this.kickDraft()
  }

  recoverMemory() {
    return this.recovery ??= this.memories.recover(this.store.lifetime.signal)
      .then(() => this.reconcileProjections()).finally(() => { this.recovery = undefined })
  }

  kick() {
    if (!this.enabled || !this.modelJobs || this.store.lifetime.signal.aborted) return
    if (!this.memoryRun) this.memoryRun = Promise.resolve().then(() => this.drainMemory()).catch(this.store.report)
      .finally(() => { this.memoryRun = undefined; this.kickDraft() })
    this.kickDraft()
  }
  private kickDraft() {
    if (!this.enabled || !this.modelJobs || this.store.lifetime.signal.aborted || this.draftRun) return
    this.draftRun = Promise.resolve().then(() => this.drainDrafts()).catch(this.store.report).finally(() => {
      this.draftRun = undefined
      if (!this.store.lifetime.signal.aborted && this.store.one("SELECT 1 FROM dt_draft WHERE state='generating' LIMIT 1")) {
        this.kickDraft()
        return
      }
      this.scheduleDeferred()
    })
  }
  private async drainMemory() {
    while (!this.store.lifetime.signal.aborted) {
      const job = this.store.one<JobRow>("SELECT * FROM dt_job WHERE state='queued' ORDER BY priority DESC,seq LIMIT 1")
      if (!job) return
      this.store.run("UPDATE dt_job SET state='running' WHERE id=?", job.id)
      try {
        const input = JSON.parse(job.input) as MemoryInput
        const source = input.kind === 'observation' ? this.store.message(input.account, input.sourceId) : undefined
        if (source) Object.assign(input, this.store.observationContext(input.account, source))
        const version = await this.memories.apply(job.id, input, this.store.lifetime.signal)
        this.store.run("UPDATE dt_job SET state='committed',version=? WHERE id=?", version, job.id)
        this.kickDraft()
      } catch (error) {
        this.store.run('UPDATE dt_job SET state=? WHERE id=?', this.store.lifetime.signal.aborted ? 'queued'
          : error instanceof ProjectionBlocked ? 'blocked' : 'failed', job.id)
        // Chat/model payloads and validator values stay out of the host log.
        if (!this.store.lifetime.signal.aborted && !(error instanceof ProjectionBlocked)) this.store.report(new Error('IM memory job failed'))
      }
      this.reconcileProjections()
    }
  }
  private async drainDrafts() {
    for (const row of this.store.rows<DraftRow>(
      "SELECT value FROM dt_draft WHERE state='deferred' AND json_extract(value,'$.retryAt')<=?", this.store.now())) {
      const draft = this.store.draftValue(row)
      this.store.put({ ...draft, state: 'generating', revision: draft.revision + 1, retryAt: undefined })
    }
    while (!this.store.lifetime.signal.aborted) {
      const row = this.store.one<DraftRow & { profile: string; correction: string | null }>(`
        SELECT d.value,d.profile,d.cutoff,j.input AS correction FROM dt_draft d
        LEFT JOIN dt_job j ON j.id=json_extract(d.value,'$.jobId')
        WHERE d.state='generating' OR (d.state='regenerating' AND j.state='committed') ORDER BY d.state DESC,d.at LIMIT 1`)
      if (!row) return
      const draft = this.store.draftValue(row)
      const archived = this.store.message(row.profile, draft.replyTo)
      const source = archived && { id: archived.id, at: archived.at, sender: archived.sender, senderId: archived.senderId,
        text: archived.text, own: archived.own, replyTo: archived.replyTo }
      const context = this.store.context(row.profile, draft.conversation)
      const participant = this.store.participants(row.profile, draft.conversation)
      const cutoff = this.store.one<{ seq: number }>('SELECT COALESCE(MAX(seq),0) AS seq FROM dt_message WHERE profile=? AND conversation=?', row.profile, draft.conversation)?.seq ?? row.cutoff
      const correction = draft.ownerClue ?? (row.correction ? (JSON.parse(row.correction) as MemoryInput).correctionFeedback : undefined)
      let boundSessionId = draft.workerSessionId
      const onSessionBound = (sessionId: string) => {
        boundSessionId = sessionId
        if (this.store.lifetime.signal.aborted) return
        const current = this.store.one<DraftRow>('SELECT value,cutoff FROM dt_draft WHERE id=?', draft.id)
        if (!current) return
        const latest = this.store.draftValue(current)
        if (latest.revision !== draft.revision || latest.state !== draft.state) return
        if (latest.workerSessionId === sessionId) return
        this.store.put({ ...latest, workerSessionId: sessionId })
      }
      try {
        const scope = { account: row.profile, conversation: draft.conversation, participants: participant }
        const conversation = this.store.conversation(row.profile, draft.conversation)
        const result = await this.brain.submitInbound({
          id: draft.id, scope, conversationTitle: conversation.title, kind: conversation.kind,
          ...draftMedia(this.store.adapter?.media, row.profile, draft.conversation, source, context),
          revision: draft.revision, at: draft.at, workerSessionId: draft.workerSessionId, onSessionBound,
          ...(correction ? { correctionFeedback: correction, originalDraft: draft.originalText } : {}),
        }, this.store.lifetime.signal)
        if (this.store.lifetime.signal.aborted) return
        const review = result.kind === 'reply' ? await this.review.reviewDraft(row.profile, draft, result.text) : undefined
        if (this.store.lifetime.signal.aborted) return
        const completed = this.store.atomic(() => {
          const current = this.store.one<DraftRow>('SELECT value,cutoff FROM dt_draft WHERE id=?', draft.id)
          if (!current) return
          const latest = this.store.draftValue(current)
          if (latest.revision !== draft.revision || latest.state !== draft.state) return
          const workerSessionId = result.workerSessionId ?? boundSessionId ?? latest.workerSessionId

          if (result.kind !== 'reply') {
            const state = result.kind === 'failed' ? 'generation_failed' : result.kind === 'defer' ? 'deferred' : result.kind
            const text = result.kind === 'ask_owner' ? result.question : result.kind === 'failed' ? result.userMessage : result.reason
            this.store.put({
              ...latest,
              state,
              text,
              workerSessionId,
              draftError: result.kind === 'failed' ? result.userMessage : undefined,
              retryAt: result.kind === 'defer' ? this.store.now() + result.retryAfterMs : undefined,
            })
            return
          }
          const text = textSchema.parse(result.text)
          const staleNewMsgCount = this.store.newer(row.profile, draft.conversation, cutoff, source?.at)
          const check = review && !review.ok ? review : this.review.inspect(row.profile, draft, text)
          const updated: Draft = {
            ...latest,
            ownerClue: undefined,
            draftError: undefined,
            workerSessionId,
            at: this.store.now(),
            gateIssues: check.issues,
            invokedSkills: result.invokedSkills,
            state: !check.ok ? 'blocked_for_review' : staleNewMsgCount ? 'stale_pending' : 'pending_review',
            staleNewMsgCount,
            revision: draft.state === 'regenerating' ? draft.revision + 1 : draft.revision,
            text,
            originalText: text,
            submittedText: undefined,
            memory: { version: result.memoryVersion, sources: result.sources, sourceIds: result.sourceIds ?? [] },
          }
          this.store.put(updated)
          this.store.run('UPDATE dt_draft SET cutoff=? WHERE id=?', cutoff, draft.id)
          return updated
        })
        if (completed) await this.review.releaseNew(row.profile, completed)
      } catch {
        if (this.store.lifetime.signal.aborted) return
        this.store.report(new Error('IM draft queue failed'))
        const current = this.store.one<DraftRow>('SELECT value,cutoff FROM dt_draft WHERE id=?', draft.id)
        if (!current) continue
        const latest = this.store.draftValue(current)
        if (latest.revision === draft.revision && latest.state === draft.state) {
          this.store.put({
            ...latest,
            state: 'generation_failed',
            text: latest.text || '拟稿处理失败，请重试',
            draftError: '拟稿处理失败，请重试',
            workerSessionId: boundSessionId ?? latest.workerSessionId,
          })
        }
      }
    }
  }
  async idle() { await Promise.allSettled([this.memoryRun, this.draftRun, this.recovery, ...this.projectionRetries]); await this.draftRun }
}
