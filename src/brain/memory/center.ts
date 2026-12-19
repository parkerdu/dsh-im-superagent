import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { memoryAction, type MemoryAction } from './actions.ts'
import { compact, MemoryMaintainer, oversized } from './maintainer.ts'
import { AccountMemoryStore } from './store.ts'
import { parseSoul, SoulStore } from './soul-store.ts'
import { parseMemoryMd, MemoryLineOps, type MemoryEntry } from './memory-ops.ts'
import { TopicStore } from './topic-store.ts'
import { CorrectionRouter, type CorrectionRequest } from './correction-router.ts'
import { PromptComposer, type ComposeInput } from './prompt-composer.ts'
import { organizeMemory } from './steward.ts'
import { detectLegacy, migrateLegacyMemory, rollbackLegacyMigration, type MigrationReport } from './migrate.ts'
import { mergeExtractionIntoDraft, selectExtractedEntries, type ExtractedEntry } from './extract.ts'
import { SkillsRegistry } from '../skills-registry.ts'
import { ProjectionBlocked, type Generate, type MemoryContext, type MemoryInput, type MemorySnapshot, type ProjectionIssue } from '../memory-port.ts'

/** Single-account Orca-style memory facade (SOUL.md + MEMORY.md + memory/<topic>.md). */
export class MemoryCenter {
  private accountStore?: AccountMemoryStore
  private soulStore?: SoulStore
  private lineOps?: MemoryLineOps
  private topicStore?: TopicStore
  private router?: CorrectionRouter
  private composer?: PromptComposer
  private account?: string
  private maintenance?: MemoryMaintainer
  private running = 0
  private runs = 0
  private migrationRun?: Promise<MigrationReport>
  readonly skills: SkillsRegistry

  constructor(private readonly path = join(homedir(), '.dsh', 'data', 'dsh-im-superagent', 'memory'), private readonly generate: Generate, readonly channel: string) {
    this.skills = new SkillsRegistry(() => this.store, channel)
  }

  private get store() {
    if (!this.accountStore) {
      this.accountStore = new AccountMemoryStore(this.path)
      this.soulStore = new SoulStore(this.accountStore)
      this.lineOps = new MemoryLineOps(this.accountStore)
      this.topicStore = new TopicStore(this.accountStore)
      this.router = new CorrectionRouter(this.accountStore, this.soulStore)
      this.composer = new PromptComposer(this.accountStore, this.topicStore)
    }
    return this.accountStore
  }
  private get soul() { this.store; return this.soulStore! }
  private get ops() { this.store; return this.lineOps! }
  private get topics() { this.store; return this.topicStore! }
  private get corrections() { this.store; return this.router! }
  private get promptComposer() { this.store; return this.composer! }

  bindAccount(account?: string) { this.account = account }
  accountId() { return this.account }
  get root() { return this.accountStore?.root ?? this.store.root }
  exists() { return existsSync(this.path) }
  startMaintenance(report: (error: Error) => void, interval?: number) {
    this.maintenance ??= new MemoryMaintainer(() => this.organize(), report)
    this.maintenance.start(interval)
  }
  async stopMaintenance() { await this.maintenance?.stop() }
  async action(input: MemoryAction, signal = new AbortController().signal) {
    await this.ensureMigrated()
    return memoryAction(this.store, input, signal)
  }
  close() {
    void this.stopMaintenance()
    this.accountStore?.close()
  }

  /** Idempotently cold-backup and migrate legacy M0/M1 data before any account write or startup resume. */
  async ensureMigrated(): Promise<MigrationReport> {
    if (!detectLegacy(this.path)) return { migrated: false }
    if (!this.migrationRun) {
      this.migrationRun = migrateLegacyMemory(this.store).finally(() => { this.migrationRun = undefined })
    }
    return this.migrationRun
  }

  // Single-track Orca extraction, overview snapshot, and recovery surface
  blockedCount(_profile?: string) { return this.accountStore?.blockedCount() ?? 0 }
  async recover(signal: AbortSignal) {
    if (detectLegacy(this.path)) await this.ensureMigrated()
    if (this.exists()) {
      await this.store.recover(signal)
      if (oversized(this.store.readAccount())) await this.organize()
    }
  }
  version(id: string) { return this.store.jobRevision(id) }
  snapshot(scope: MemoryContext, budget = 48_000): MemorySnapshot {
    const account = this.store.readAccount()
    let remaining = Math.max(0, budget)
    const take = (text: string) => {
      if (!text || remaining <= 0) return ''
      const slice = text.length <= remaining ? text : text.slice(0, remaining)
      remaining -= slice.length
      return slice
    }
    const memoryMd = take(account.memoryMd)
    const peopleMd = take(account.topics['people.md'] ?? '')
    const notes = Object.entries(account.topics)
      .filter(([file]) => file !== 'people.md')
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([file, content]) => ({ path: `memory/${file}`, content: take(content) }))
      .filter(note => note.content)
    return {
      version: account.revision,
      memoryMd,
      peopleMd,
      notes,
      sourceIds: this.store.jobSourceIds(scope),
    }
  }
  projections(scope: Pick<MemoryContext, 'account' | 'conversation'>): ProjectionIssue[] {
    return this.store.listBlockedJobs(scope)
  }
  async retryProjection(scope: Pick<MemoryContext, 'account' | 'conversation'>, id: string, signal: AbortSignal): Promise<boolean> {
    return this.store.retryBlockedJob(scope, id, signal, (draft, payload) => {
      const saved = payload as { entries: ExtractedEntry[]; peerName: string; sourceAt: number; kind?: MemoryInput['kind'] }
      mergeExtractionIntoDraft(draft, saved.entries, saved.peerName, saved.sourceAt, saved.kind)
    })
  }
  async apply(id: string, input: MemoryInput, signal: AbortSignal): Promise<number> {
    await this.ensureMigrated()
    const done = this.store.jobRevision(id)
    if (done !== undefined) return done
    if (this.store.isJobBlocked(id)) throw new ProjectionBlocked('foreign')
    const composed = this.composePrompt({
      conversationTitle: input.peerInfo.name,
      recentText: input.source?.text ?? '',
    })
    const raw = input.kind === 'approved' || input.kind === 'dismissed' ? { entries: [] }
      : await this.generate(input.kind, { ...input, committedMemory: composed.xml }, signal)
    signal.throwIfAborted()
    const entries = selectExtractedEntries(input, raw)
    const peerName = input.peerInfo.name || input.peerInfo.id
    const summary = input.kind === 'edited' || input.kind === 'self_sent'
      ? '从人工改稿中提取长期记忆'
      : input.kind === 'correction'
        ? '记入人工矫正记忆'
        : `记录背景观察（${peerName}）`
    const payload = { entries, peerName, sourceAt: input.sourceAt, kind: input.kind }
    const { revision } = await this.store.commitJob(
      signal,
      { id, account: input.account, conversation: input.conversation, sourceId: input.sourceId },
      'steward',
      summary,
      payload,
      draft => mergeExtractionIntoDraft(draft, entries, peerName, input.sourceAt, input.kind),
    )
    return revision
  }

  // Account-level Orca memory surface
  readAccount() {
    const raw = this.store.readAccount()
    return {
      revision: raw.revision,
      soul: parseSoul(raw.soul, raw.revision),
      entries: parseMemoryMd(raw.memoryMd),
      topics: this.topics.list(raw.topics),
      proposals: this.soul.listProposals(),
      lastMaintenance: this.store.lastMaintenance(),
    }
  }

  readSoul() { return this.soul.read() }
  async saveSoul(raw: string, baseRevision?: number) {
    await this.ensureMigrated()
    return this.soul.saveByOwner(raw, baseRevision)
  }
  proposeSoul(feedback: string, rationale?: string) { return this.soul.proposeDiff(feedback, rationale) }
  async confirmSoulProposal(proposalId: string, baseRevision?: number, editedAfter?: string) {
    await this.ensureMigrated()
    return this.soul.confirmProposal(proposalId, baseRevision, editedAfter)
  }

  hardGuards(): string[] {
    if (detectLegacy(this.path)) throw new ProjectionBlocked('migration_required')
    return this.soul.hardGuards()
  }
  async listHardGuards(): Promise<string[]> { await this.ensureMigrated(); return this.soul.hardGuards() }

  listEntries(query?: string) { return this.ops.list(query) }
  async remember(input: { text: string; date?: string; topic?: string; source?: MemoryEntry['source'] }, baseRevision?: number) {
    await this.ensureMigrated()
    return this.ops.remember({ ...input, source: input.source ?? 'manual' }, baseRevision)
  }
  async replaceEntry(id: string, text: string, baseRevision?: number, topic?: string | null) {
    await this.ensureMigrated()
    return this.ops.replace(id, text, baseRevision, topic)
  }
  async forgetEntry(id: string, baseRevision?: number) {
    await this.ensureMigrated()
    return this.ops.forget(id, baseRevision)
  }

  listTopics() { return this.topics.list() }
  readTopic(topic: string) { return this.topics.read(topic) }
  async writeTopic(topic: string, content: string, baseRevision?: number) {
    await this.ensureMigrated()
    return this.topics.write(topic, content, baseRevision)
  }
  async deleteTopic(topic: string, baseRevision?: number) {
    await this.ensureMigrated()
    return this.topics.remove(topic, baseRevision)
  }

  async submitCorrection(req: CorrectionRequest) {
    if (req.action !== 'once') await this.ensureMigrated()
    return this.corrections.route(req)
  }

  steward() { return { running: this.running, runs: this.runs, blocked: this.accountStore?.blockedCount() ?? 0 } }
  async organize(baseRevision?: number) {
    await this.ensureMigrated()
    if (this.running) throw new Error('maintenance_running')
    this.running++
    try {
      let stats = { deduplicatedEntries: 0, normalizedTopics: 0 }
      const committed = await this.store.commit('maintenance', baseRevision, '整理长期记忆与详细笔记', async draft => {
        const { deduplicatedEntries } = compact(draft)
        const organized = await organizeMemory({ memoryMd: draft.memoryMd, topics: draft.topics })
        draft.memoryMd = organized.memoryMd
        draft.topics = organized.topics
        stats = { ...organized.stats, deduplicatedEntries }
      })
      this.runs++
      return { revision: committed.revision, snapshotId: committed.snapshotId, stats }
    } finally { this.running-- }
  }

  listSnapshots() { return this.store.listSnapshots() }
  async rollback(snapshotId: string, baseRevision: number) {
    await this.ensureMigrated()
    return this.store.rollback(snapshotId, baseRevision)
  }

  composePrompt(input: Omit<ComposeInput, 'skillsXml'> = {}, includeCatalog = true) {
    return this.promptComposer.compose({ ...input, skillsXml: includeCatalog ? this.skills.preview().xml : '' })
  }
  previewInjection(input: Omit<ComposeInput, 'skillsXml'> = {}) { return this.composePrompt(input) }

  migrate() { return migrateLegacyMemory(this.store) }
  rollbackMigration() {
    const root = this.store.root
    this.close()
    this.accountStore = undefined
    return rollbackLegacyMigration(root)
  }
}
