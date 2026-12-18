import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lock } from 'proper-lockfile'
import { ProjectionBlocked } from '../memory-port.ts'

export const MANAGED_MARKER = '<!-- Managed by dsh-superagent -->'
export const TOPIC_FILE_PATTERN = /^[a-z0-9-]{1,32}\.md$/
export type Actor = 'owner' | 'steward' | 'migration'

export interface AccountDraft {
  soul: string
  memoryMd: string
  topics: Record<string, string>
}
export interface AccountRawState extends AccountDraft {
  revision: number
}
export interface AccountSnapshotMeta {
  id: string
  revision: number
  actor: Actor
  summary: string
  at: number
}
export interface SoulProposalRecord {
  proposalId: string
  before: string
  after: string
  addedRule: string
  feedback: string
  rationale: string
  createdAt: number
}

/** Stale revision, missing snapshot/entry/topic/proposal or invalid topic filename. */
export class MemoryConflict extends Error {}
/** Non-owner write attempt against SOUL.md. */
export class SoulWriteForbidden extends Error {}
/** Internal sentinel indicating an unmanaged file or non-regular entry at a managed memory target. */
class ForeignFile extends Error {}

export function stripManagedHeader(raw: string): string {
  return raw.startsWith(MANAGED_MARKER + '\n') ? raw.slice(MANAGED_MARKER.length + 1) : raw
}

interface PendingCommit {
  meta: AccountSnapshotMeta
  next: AccountRawState
  writes: Record<string, string>
  deletes: string[]
}

async function syncDir(path: string) {
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

const emptyState = (): AccountRawState => ({ revision: 0, soul: '', memoryMd: '', topics: {} })

/** Single durable writer for account-level SOUL.md, MEMORY.md, memory/<topic>.md and immutable snapshots. */
export class AccountMemoryStore {
  readonly root: string
  private readonly db: DatabaseSync

  constructor(path: string) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    this.root = realpathSync(path)
    this.db = new DatabaseSync(join(this.root, '.ledger.sqlite'))
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = FULL;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS account_snapshots (
          id TEXT PRIMARY KEY,
          revision INTEGER UNIQUE NOT NULL,
          actor TEXT NOT NULL,
          summary TEXT NOT NULL,
          at INTEGER NOT NULL,
          state TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS account_pending (
          only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
          value TEXT NOT NULL,
          blocked INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS account_blocked (
          only_row INTEGER PRIMARY KEY CHECK (only_row = 1)
        );
        CREATE TABLE IF NOT EXISTS soul_proposals (
          id TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS migration_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        COMMIT;
      `)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close() { this.db.close() }

  readAccount(): AccountRawState {
    const row = this.db.prepare('SELECT state FROM account_snapshots ORDER BY revision DESC LIMIT 1').get()
    return row ? JSON.parse(String(row.state)) as AccountRawState : emptyState()
  }

  readSnapshot(snapshotId: string): AccountRawState {
    const row = this.db.prepare('SELECT state FROM account_snapshots WHERE id = ?').get(snapshotId)
    if (!row) throw new MemoryConflict('missing_snapshot')
    return JSON.parse(String(row.state)) as AccountRawState
  }

  listSnapshots(): AccountSnapshotMeta[] {
    return this.db.prepare('SELECT id, revision, actor, summary, at FROM account_snapshots ORDER BY revision DESC').all()
      .map(row => ({
        id: String(row.id),
        revision: Number(row.revision),
        actor: String(row.actor) as Actor,
        summary: String(row.summary),
        at: Number(row.at),
      }))
  }

  blockedCount(): number {
    const row = this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM account_blocked) + (SELECT COUNT(*) FROM account_pending WHERE blocked = 1) AS n`).get()
    return Number(row?.n ?? 0) > 0 ? 1 : 0
  }

  saveProposal(record: SoulProposalRecord) {
    this.db.prepare('INSERT OR REPLACE INTO soul_proposals(id, value) VALUES (?, ?)').run(record.proposalId, JSON.stringify(record))
  }

  getProposal(id: string): SoulProposalRecord | undefined {
    const row = this.db.prepare('SELECT value FROM soul_proposals WHERE id = ?').get(id)
    return row ? JSON.parse(String(row.value)) as SoulProposalRecord : undefined
  }

  deleteProposal(id: string) {
    this.db.prepare('DELETE FROM soul_proposals WHERE id = ?').run(id)
  }

  listProposals(): SoulProposalRecord[] {
    return this.db.prepare('SELECT value FROM soul_proposals ORDER BY rowid DESC').all()
      .map(row => JSON.parse(String(row.value)) as SoulProposalRecord)
  }

  async withLock<T>(signal: AbortSignal, work: (scoped: AbortSignal) => Promise<T>): Promise<T> {
    const guard = new AbortController()
    const scoped = AbortSignal.any([signal, guard.signal])
    const release = await lock(this.root, {
      stale: 30_000, update: 5000,
      retries: { retries: 120, minTimeout: 200, maxTimeout: 500, factor: 1.2 },
      onCompromised: cause => guard.abort(cause),
    })
    try {
      scoped.throwIfAborted()
      return await work(scoped)
    } finally {
      await release().catch(error => { if (!guard.signal.aborted) throw error })
    }
  }

  async commit(
    actor: Actor,
    baseRevision: number | undefined,
    summary: string,
    mutate: (draft: AccountDraft) => void | Promise<void>,
  ): Promise<{ revision: number; snapshotId: string; state: AccountRawState }> {
    return this.withLock(new AbortController().signal, async signal => {
      await this.resumePending(signal)
      const previous = this.readAccount()
      if (baseRevision !== undefined && previous.revision !== baseRevision) {
        throw new MemoryConflict('stale_revision')
      }
      const draft: AccountDraft = {
        soul: previous.soul,
        memoryMd: previous.memoryMd,
        topics: { ...previous.topics },
      }
      await mutate(draft)
      if (actor !== 'owner' && actor !== 'migration' && draft.soul !== previous.soul) {
        throw new SoulWriteForbidden('steward_cannot_modify_soul')
      }
      for (const topic of Object.keys(draft.topics)) {
        if (!TOPIC_FILE_PATTERN.test(topic)) throw new MemoryConflict('invalid_topic')
      }
      const writes: Record<string, string> = {}
      const deletes: string[] = []
      if (draft.soul !== previous.soul) writes['SOUL.md'] = draft.soul
      if (draft.memoryMd !== previous.memoryMd) writes['MEMORY.md'] = draft.memoryMd
      for (const [topic, content] of Object.entries(draft.topics)) {
        if (content !== previous.topics[topic]) writes[`memory/${topic}`] = content
      }
      for (const topic of Object.keys(previous.topics)) {
        if (!(topic in draft.topics)) deletes.push(`memory/${topic}`)
      }
      try {
        for (const rel of [...Object.keys(writes), ...deletes]) await this.resolveManaged(rel, rel in writes)
      } catch (error) {
        if (error instanceof ForeignFile) {
          this.db.prepare('INSERT OR IGNORE INTO account_blocked VALUES (1)').run()
          throw new ProjectionBlocked('foreign')
        }
        throw error
      }
      const next: AccountRawState = { ...draft, revision: previous.revision + 1 }
      const meta: AccountSnapshotMeta = { id: randomUUID(), revision: next.revision, actor, summary, at: Date.now() }
      const pending: PendingCommit = { meta, next, writes, deletes }
      signal.throwIfAborted()
      this.db.prepare('INSERT INTO account_pending(only_row, value, blocked) VALUES (1, ?, 0)').run(JSON.stringify(pending))
      await this.resumePending(signal)
      return { revision: next.revision, snapshotId: meta.id, state: next }
    })
  }

  async rollback(snapshotId: string, baseRevision: number): Promise<{ revision: number; snapshotId: string }> {
    const target = this.readSnapshot(snapshotId)
    const { revision, snapshotId: nextId } = await this.commit('owner', baseRevision, `恢复到版本 v${target.revision}`, draft => {
      draft.soul = target.soul
      draft.memoryMd = target.memoryMd
      draft.topics = { ...target.topics }
    })
    return { revision, snapshotId: nextId }
  }

  async recover(signal: AbortSignal) {
    return this.withLock(signal, async scoped => {
      try { await this.resumePending(scoped) }
      catch (error) { if (!(error instanceof ProjectionBlocked)) throw error }
    })
  }

  private async resumePending(signal: AbortSignal) {
    const row = this.db.prepare('SELECT value FROM account_pending WHERE only_row = 1').get()
    if (!row) return
    const pending = JSON.parse(String(row.value)) as PendingCommit
    try {
      for (const [rel, body] of Object.entries(pending.writes)) {
        signal.throwIfAborted()
        const dest = await this.resolveManaged(rel, true)
        const text = MANAGED_MARKER + '\n' + (body.endsWith('\n') || !body ? body : body + '\n')
        await this.atomicWrite(dest, text, signal, true)
      }
      for (const rel of pending.deletes) {
        signal.throwIfAborted()
        const dest = await this.resolveManaged(rel, false)
        await rm(dest, { force: true })
        await syncDir(dirname(dest)).catch(() => {})
      }
      signal.throwIfAborted()
      const snapDir = join(this.root, '.snapshots')
      await mkdir(snapDir, { recursive: true, mode: 0o700 })
      const snapDest = join(snapDir, `${pending.meta.revision}-${pending.meta.id}.json`)
      await this.atomicWrite(snapDest, JSON.stringify({ meta: pending.meta, state: pending.next }, null, 2) + '\n', signal, false)
    } catch {
      this.db.prepare('UPDATE account_pending SET blocked = 1 WHERE only_row = 1').run()
      throw new ProjectionBlocked('blocked')
    }
    signal.throwIfAborted()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT INTO account_snapshots VALUES (?, ?, ?, ?, ?, ?)').run(
        pending.meta.id, pending.meta.revision, pending.meta.actor, pending.meta.summary, pending.meta.at, JSON.stringify(pending.next),
      )
      this.db.prepare('DELETE FROM account_pending WHERE only_row = 1').run()
      this.db.prepare('DELETE FROM account_blocked WHERE only_row = 1').run()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private async atomicWrite(destination: string, data: string, signal: AbortSignal, verifyManaged: boolean) {
    const temporary = join(dirname(destination), `.acct-${randomUUID()}.tmp`)
    try {
      const handle = await open(temporary, 'wx', 0o600)
      try { await handle.writeFile(data, 'utf8'); await handle.sync() } finally { await handle.close() }
      signal.throwIfAborted()
      if (verifyManaged) await this.resolveManaged(relative(this.root, destination), true)
      signal.throwIfAborted()
      await rename(temporary, destination)
      await syncDir(dirname(destination))
    } finally {
      await rm(temporary, { force: true })
    }
  }

  private async resolveManaged(rel: string, ensureDir: boolean): Promise<string> {
    const parts = rel.split('/')
    const file = parts.pop()!
    if (!parts.every(part => part === 'memory') || !file.endsWith('.md')) throw new Error('Invalid memory path')
    let dir = this.root
    for (const part of parts) {
      const parent = dir
      dir = join(parent, part)
      if (ensureDir) {
        try { await mkdir(dir, { mode: 0o700 }); await syncDir(parent) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
      }
      try {
        if (!(await lstat(dir)).isDirectory()) throw new ForeignFile()
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !ensureDir) return join(dir, file)
        throw error
      }
    }
    const destination = join(dir, file)
    try {
      const stat = await lstat(destination)
      if (!stat.isFile()) throw new ForeignFile()
      const current = await readFile(destination, 'utf8')
      if (!current.startsWith(MANAGED_MARKER + '\n')) throw new ForeignFile()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return destination
  }
}
