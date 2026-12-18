import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Memory, defaultMemoryRoot } from './ledger.ts'
import { AccountMemoryStore } from './store.ts'
import { SoulStore } from './soul-store.ts'
import { MemoryLineOps, type MemoryEntry } from './memory-ops.ts'
import { TopicStore } from './topic-store.ts'
import { CorrectionRouter, type CorrectionRequest } from './correction-router.ts'
import { PromptComposer, type ComposeInput } from './prompt-composer.ts'
import { organizeMemory } from './steward.ts'
import { detectLegacy, migrateLegacyMemory, rollbackLegacyMigration, type MigrationReport } from './migrate.ts'
import { SkillsRegistry } from '../skills-registry.ts'
import type { Generate, MemoryContext, MemoryInput } from '../memory-port.ts'

/** Single-account Orca-style memory facade (SOUL.md + MEMORY.md + memory/<topic>.md). */
export class MemoryCenter {
  private opened?: Memory
  private accountStore?: AccountMemoryStore
  private soulStore?: SoulStore
  private lineOps?: MemoryLineOps
  private topicStore?: TopicStore
  private router?: CorrectionRouter
  private composer?: PromptComposer
  private account?: string
  private running = 0
  private runs = 0
  private migrationRun?: Promise<MigrationReport>
  readonly skills: SkillsRegistry

  constructor(private readonly path = defaultMemoryRoot(), private readonly generate: Generate, readonly channel: string) {
    this.skills = new SkillsRegistry(() => this.ledger, channel)
  }

  private get ledger() { return this.opened ??= new Memory(this.path, this.generate) }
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
  get root() { return this.opened?.root ?? this.accountStore?.root ?? this.store.root }
  exists() { return existsSync(join(this.path, '.ledger.sqlite')) || detectLegacy(this.path) }
  close() {
    this.opened?.close()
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

  // Legacy M0 extraction / projection compatibility
  blockedCount(profile: string) { return (this.opened?.blockedCount(profile) ?? 0) + (this.accountStore?.blockedCount() ?? 0) }
  async recover(signal: AbortSignal) {
    if (existsSync(join(this.path, '.ledger.sqlite'))) await this.ledger.recover(signal)
    if (detectLegacy(this.path)) await this.ensureMigrated()
    if (this.exists()) await this.store.recover(signal)
  }
  version(id: string) { return this.ledger.version(id) }
  snapshot(scope: MemoryContext, budget: number) { return this.ledger.snapshot(scope, budget) }
  projections(scope: MemoryContext) { return this.ledger.projections(scope) }
  retryProjection(...args: Parameters<Memory['retryProjection']>) { return this.ledger.retryProjection(...args) }
  apply(id: string, input: MemoryInput, signal: AbortSignal) { return this.ledger.apply(id, input, signal) }

  // Account-level Orca memory surface
  readAccount() {
    const raw = this.store.readAccount()
    return {
      revision: raw.revision,
      soul: this.soul.read(),
      entries: this.ops.list(),
      topics: this.topics.list(),
      proposals: this.soul.listProposals(),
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

  hardGuards(): string[] { return this.soul.hardGuards() }
  async listHardGuards(): Promise<string[]> { return this.soul.hardGuards() }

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
    if (req.action === 'memory') await this.ensureMigrated()
    return this.corrections.route(req)
  }

  steward() { return { running: this.running, runs: this.runs, blocked: this.accountStore?.blockedCount() ?? 0 } }
  async organize(baseRevision?: number) {
    await this.ensureMigrated()
    this.running++
    try {
      let stats = { deduplicatedEntries: 0, normalizedTopics: 0 }
      const committed = await this.store.commit('steward', baseRevision, '整理长期记忆与详细笔记', async draft => {
        const organized = await organizeMemory({ memoryMd: draft.memoryMd, topics: draft.topics })
        draft.memoryMd = organized.memoryMd
        draft.topics = organized.topics
        stats = organized.stats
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

  composePrompt(input: Omit<ComposeInput, 'skillsXml'> = {}) {
    return this.promptComposer.compose({ ...input, skillsXml: this.skills.preview().xml })
  }
  previewInjection(input: Omit<ComposeInput, 'skillsXml'> = {}) { return this.composePrompt(input) }

  migrate() { return migrateLegacyMemory(this.store) }
  rollbackMigration() {
    const root = this.store.root
    this.close()
    this.opened = undefined
    this.accountStore = undefined
    return rollbackLegacyMigration(root)
  }
}
