import { compact, oversized } from './maintainer.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { lock, lockSync } from 'proper-lockfile'
import { ProjectionBlocked, type MemoryContext, type ProjectionIssue } from '../memory-port.ts'
import { atomic, body, directory, managed, metadata, names, note, read, target, TOPIC_FILE_PATTERN } from './files.ts'
export { MANAGED_MARKER, TOPIC_FILE_PATTERN } from './files.ts'

export type Actor = 'owner' | 'steward' | 'migration' | 'agent' | 'maintenance'
export interface AccountDraft { soul: string; memoryMd: string; topics: Record<string, string> }
export interface AccountRawState extends AccountDraft { revision: number }
export interface AccountSnapshotMeta { id: string; revision: number; actor: Actor; summary: string; at: number }
export interface SoulProposalRecord {
  proposalId: string; before: string; after: string; addedRule: string; feedback: string; rationale: string; createdAt: number
}
/** A stale revision or an invalid memory operation. */
export class MemoryConflict extends Error {}
/** Generic extraction jobs cannot edit the account persona. */
export class SoulWriteForbidden extends Error {}
export function stripManagedHeader(raw: string) {
  return raw.startsWith(managed('')) ? raw.slice(managed('').length) : raw
}

export interface AccountJobMeta { id: string; account: string; conversation: string; sourceId: string }
type Scope = Pick<MemoryContext, 'account' | 'conversation'>
type Job = AccountJobMeta & { revision: number }
type Blocked = { job: AccountJobMeta; actor: Actor; summary: string; payload: unknown; issues: ProjectionIssue[] }
type Ref = { channel: string; id: string; value: object }
type Change = Record<string, string | null>
type Header = { meta: AccountSnapshotMeta; lengths: [string, number][]; job?: Job }
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const scoped = (job: AccountJobMeta, scope: Scope) => job.account === scope.account && job.conversation === scope.conversation
const files = (state: AccountDraft): Record<string, string> => ({
  'SOUL.md': state.soul, 'MEMORY.md': state.memoryMd,
  ...Object.fromEntries(Object.entries(state.topics).map(([file, value]) => ['memory/' + file, value])),
})

function encode(meta: AccountSnapshotMeta, changes: Change, job?: Job) {
  const lengths = Object.entries(changes).map(([rel, value]) => [rel, value?.length ?? -1])
  return note({ meta, lengths, job }, Object.values(changes).join(''))
}
function decode(raw: string) {
  const header = metadata<Header>(raw)
  let offset = raw.indexOf(' -->\n') + 5
  const changes: Change = {}
  for (const [rel, size] of header.lengths) {
    changes[rel] = size < 0 ? null : raw.slice(offset, offset + size)
    offset += Math.max(0, size)
  }
  if (offset !== raw.length) throw new ProjectionBlocked('invalid_snapshot')
  return { ...header, changes }
}

/** Live files are authoritative. Markdown deltas retain rollback history and double as a redo record. */
export class AccountMemoryStore {
  readonly root: string
  private readonly history: string
  private readonly pending: string
  private blocked = false
  constructor(path: string) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    this.root = realpathSync(path)
    this.history = join(this.root, '.snapshots')
    this.pending = join(this.root, '.pending.md')
  }
  close() { /* No open handles. */ }

  private refs(): Ref[] { return JSON.parse(read(join(this.root, 'skills-enabled.json')) ?? '[]') }
  references<T>(channel: string): T[] {
    return this.refs().filter(item => item.channel === channel).map(item => item.value as T)
  }
  reference(channel: string, id: string, value?: object) {
    const release = lockSync(join(this.root, 'skills-enabled.json'), { realpath: false })
    try {
      const refs = this.refs().filter(item => item.id !== id || item.channel !== channel)
      if (value) refs.push({ channel, id, value })
      atomic(join(this.root, 'skills-enabled.json'), JSON.stringify(refs, null, 2) + '\n')
    } finally { release() }
  }

  private revisions() {
    return names(this.history).filter(name => /^\d+-[a-zA-Z0-9_-]+\.md$/.test(name))
      .sort((a, b) => parseInt(b) - parseInt(a))
  }
  private snapshot(name: string) { return read(join(this.history, name))! }
  readAccount(): AccountRawState {
    const pending = read(this.pending)
    const latest = this.revisions()[0]
    if (pending) return this.replay(latest)
    const topics: Record<string, string> = {}
    const dir = join(this.root, 'memory')
    try {
      for (const name of names(dir).filter(name => TOPIC_FILE_PATTERN.test(name))) {
        const content = body(this.root, 'memory/' + name)
        if (content !== undefined) topics[name] = content
      }
    } catch (error) { if (!(error instanceof ProjectionBlocked)) throw error }
    const soul = target(this.root, 'SOUL.md').body ?? ''
    const memoryMd = body(this.root, 'MEMORY.md') ?? ''
    // A remote process may have started or completed a multi-file rename while we were reading.
    if (read(this.pending) || latest !== this.revisions()[0]) return this.replay(this.revisions()[0])
    return { revision: latest ? parseInt(latest) : 0, soul, memoryMd, topics }
  }
  private replay(latest?: string): AccountRawState {
    const state: AccountRawState = { revision: 0, soul: '', memoryMd: '', topics: {} }
    if (!latest) return state
    for (const name of this.revisions().reverse()) {
      const { meta, changes } = decode(this.snapshot(name))
      state.revision = meta.revision
      for (const [rel, value] of Object.entries(changes)) {
        if (rel === 'SOUL.md') state.soul = value ?? ''
        else if (rel === 'MEMORY.md') state.memoryMd = value ?? ''
        else if (value === null) delete state.topics[rel.slice(7)]
        else state.topics[rel.slice(7)] = value
      }
      if (name === latest) break
    }
    return state
  }
  readSnapshot(id: string) {
    const name = this.revisions().find(file => file.slice(file.indexOf('-') + 1) === id + '.md')
    if (!name) throw new MemoryConflict('missing_snapshot')
    return this.replay(name)
  }
  lastMaintenance() {
    const raw = read(join(this.root, '.maintenance.md'))
    return raw ? metadata<{ at: number }>(raw).at : undefined
  }
  listSnapshots() { return this.revisions().map(name => metadata<Header>(this.snapshot(name)).meta) }

  private record(folder: string, id: string) {
    const dir = join(this.root, folder)
    directory(dir)
    return join(dir, digest(id) + '.md')
  }
  private records<T>(folder: string) {
    const dir = join(this.root, folder)
    return names(dir).filter(name => /^[a-f0-9]{64}\.md$/.test(name)).map(name => metadata<T>(read(join(dir, name))!))
  }
  blockedCount() { return Number(this.blocked || !!read(this.pending)) + this.records<Blocked>('.blocked').length }
  jobRevision(id: string) {
    const raw = read(this.record('.jobs', id))
    return raw ? metadata<Job>(raw).revision : undefined
  }
  isJobBlocked(id: string) { return !!read(this.record('.blocked', id)) }
  jobSourceIds(scope: Scope) {
    return [...new Set(this.records<Job>('.jobs').filter(job => scoped(job, scope))
      .sort((a, b) => b.revision - a.revision).map(job => job.sourceId).filter(Boolean))]
  }
  listBlockedJobs(scope: Scope) {
    return this.records<Blocked>('.blocked').filter(row => scoped(row.job, scope)).flatMap(row => row.issues)
  }
  saveProposal(record: SoulProposalRecord) { atomic(this.record('.proposals', record.proposalId), note(record)) }
  getProposal(id: string) {
    const raw = read(this.record('.proposals', id))
    return raw ? metadata<SoulProposalRecord>(raw) : undefined
  }
  deleteProposal(id: string) { rmSync(this.record('.proposals', id), { force: true }) }
  listProposals() { return this.records<SoulProposalRecord>('.proposals').sort((a, b) => b.createdAt - a.createdAt) }

  importSnapshot(meta: AccountSnapshotMeta, state: AccountDraft, previous?: AccountDraft) {
    if (!Number.isSafeInteger(meta.revision) || !/^[a-z0-9_-]+$/i.test(meta.id)) throw new MemoryConflict('invalid_snapshot')
    const changes: Change = files(state)
    for (const rel of Object.keys(previous ? files(previous) : {})) if (!(rel in changes)) changes[rel] = null
    directory(this.history, true)
    atomic(join(this.history, meta.revision + '-' + meta.id + '.md'), encode(meta, changes))
  }
  importPending(row: { meta: AccountSnapshotMeta; writes: Change; deletes: string[]; job?: AccountJobMeta }) {
    const changes = { ...row.writes }
    for (const file of row.deletes) changes[file] = null
    for (const file of Object.keys(changes)) target(this.root, file)
    atomic(this.pending, encode(row.meta, changes, row.job && { ...row.job, revision: row.meta.revision }))
    this.resumePending()
  }
  importJob(job: Job) { this.finishJob(job) }
  importBlocked(row: Blocked) { atomic(this.record('.blocked', row.job.id), note(row)) }
  async withLock<T>(signal: AbortSignal, work: (scoped: AbortSignal) => Promise<T>): Promise<T> {
    const guard = new AbortController()
    const scoped = AbortSignal.any([signal, guard.signal])
    const release = await lock(this.root, {
      stale: 30_000, update: 5000,
      retries: { retries: 400, minTimeout: 5, maxTimeout: 100, factor: 1.3, randomize: true },
      onCompromised: cause => guard.abort(cause),
    })
    try {
      scoped.throwIfAborted()
      this.resumePending()
      return await work(scoped)
    } finally { await release().catch(error => { if (!guard.signal.aborted) throw error }) }
  }
  private finishJob(job: Job) {
    atomic(this.record('.jobs', job.id), note(job))
    rmSync(this.record('.blocked', job.id), { force: true })
  }
  private resumePending() {
    const raw = read(this.pending)
    if (!raw) return
    const { changes, meta, job } = decode(raw)
    if (!Number.isSafeInteger(meta.revision) || !/^[a-f0-9-]+$/.test(meta.id)) throw new ProjectionBlocked('invalid_snapshot')
    directory(this.history, true)
    for (const [rel, value] of Object.entries(changes)) {
      const { path } = target(this.root, rel)
      if (value === null) rmSync(path, { force: true })
      else atomic(path, managed(value))
    }
    atomic(join(this.history, meta.revision + '-' + meta.id + '.md'), raw)
    if (job) this.finishJob(job)
    rmSync(this.pending)
    this.blocked = false
  }
  async recover(signal: AbortSignal) { await this.withLock(signal, async () => {}) }

  async commit(actor: Actor, baseRevision: number | undefined, summary: string,
    mutate: (draft: AccountDraft) => void | Promise<void>, signal = new AbortController().signal) {
    return this.withLock(signal, scoped => this.commitLocked(scoped, actor, baseRevision, summary, mutate))
  }
  async commitJob(signal: AbortSignal, job: AccountJobMeta, actor: Actor, summary: string, payload: unknown,
    mutate: (draft: AccountDraft) => void | Promise<void>) {
    return this.withLock(signal, async scoped => {
      const done = this.jobRevision(job.id)
      if (done !== undefined) return { revision: done }
      if (this.isJobBlocked(job.id)) throw new ProjectionBlocked('foreign')
      return this.commitLocked(scoped, actor, undefined, summary, mutate, job, payload)
    })
  }
  async retryBlockedJob(scope: Scope, id: string, signal: AbortSignal, apply: (draft: AccountDraft, payload: unknown) => void) {
    return this.withLock(signal, async active => {
      const raw = read(this.record('.blocked', id))
      if (!raw) return false
      const row = metadata<Blocked>(raw)
      if (!scoped(row.job, scope)) return false
      await this.commitLocked(active, row.actor, undefined, row.summary, draft => apply(draft, row.payload), row.job, row.payload)
      return true
    })
  }
  async commitLocked(signal: AbortSignal, actor: Actor, base: number | undefined, summary: string,
    mutate: (draft: AccountDraft) => void | Promise<void>, job?: AccountJobMeta, payload?: unknown) {
    const previous = this.readAccount()
    if (base !== undefined && previous.revision !== base) throw new MemoryConflict('stale_revision')
    const draft: AccountDraft = { soul: previous.soul, memoryMd: previous.memoryMd, topics: { ...previous.topics } }
    await mutate(draft)
    signal.throwIfAborted()
    if (actor === 'steward' && draft.soul !== previous.soul) throw new SoulWriteForbidden('steward_cannot_modify_soul')
    const maintained = actor === 'maintenance' || oversized(draft)
    if (maintained && actor !== 'maintenance') compact(draft)
    const before = files(previous), after = files(draft)
    const changes: Change = {}
    const issues: ProjectionIssue[] = []
    for (const rel of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[rel] === after[rel]) continue
      changes[rel] = after[rel] ?? null
      try { target(this.root, rel) } catch (error) {
        if (!(error instanceof ProjectionBlocked)) throw error
        issues.push({ id: job?.id ?? '', path: rel, error: 'foreign' })
      }
    }
    if (issues.length) {
      if (job) atomic(this.record('.blocked', job.id), note({ job, actor, summary, payload, issues }))
      else this.blocked = true
      throw new ProjectionBlocked('foreign')
    }
    if ((job || actor === 'agent') && !Object.keys(changes).length) {
      if (job) this.finishJob({ ...job, revision: previous.revision })
      return { revision: previous.revision, snapshotId: '', state: previous }
    }
    const revision = previous.revision + 1
    const meta = { id: randomUUID(), revision, actor, summary, at: Date.now() }
    atomic(this.pending, encode(meta, changes, job && { ...job, revision }))
    this.resumePending()
    if (maintained) atomic(join(this.root, '.maintenance.md'), note({ at: meta.at }))
    return { revision, snapshotId: meta.id, state: { ...draft, revision } }
  }
  async rollback(snapshotId: string, baseRevision: number) {
    const target = this.readSnapshot(snapshotId)
    const result = await this.commit('owner', baseRevision, '恢复到版本 v' + target.revision, draft => {
      draft.soul = target.soul
      draft.memoryMd = target.memoryMd
      const archive = draft.topics['archive.md']
      draft.topics = target.topics
      if (archive) draft.topics['archive.md'] = archive
    })
    return { revision: result.revision, snapshotId: result.snapshotId }
  }
}
