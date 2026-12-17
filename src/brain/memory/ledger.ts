import { snapshot, empty, scopeSchema, type Snapshot, type Workspace } from './snapshots.ts'
import { MemoryConflict } from './rules-store.ts'
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lock } from 'proper-lockfile'
import { z } from 'zod'
import { priority, ProjectionBlocked, type MemoryContext, type MemoryInput, type Generate, type MemorySnapshot, type ProjectionIssue } from '../memory-port.ts'
export { ProjectionBlocked } from '../memory-port.ts'
export const defaultMemoryRoot = () => join(homedir(), '.dsh', 'data', 'dsh-im-superagent', 'memory')

const fileKinds = z.enum(['memory', 'people', 'notes'])
const proposal = z.object({ entries: z.array(z.object({
  file: fileKinds,
  key: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/),
  text: z.string().trim().min(1).max(800).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f]+$/u),
}).strict()).max(12) }).strict()

type Entry = {
  file: z.infer<typeof fileKinds>; key: string; text: string; account: string; conversation: string; person: string
  path: string; source: string; at: number; revision: number; version: number; priority: number
}
type Journal = { id: string; account: string; conversation: string; version: number; entries: Entry[] }
type FileIssue = Pick<ProjectionIssue, 'path' | 'error'>
const pathsOf = (journal: Journal) => [...new Set(journal.entries.map(entry => entry.path))]
const mayReplace = (old: Entry | undefined, next: Entry) => !old || next.priority > old.priority || next.priority === old.priority &&
  (next.at > old.at || next.at === old.at && (next.revision > old.revision ||
    next.revision === old.revision && next.version >= old.version))

function fallback(input: MemoryInput) {
  if (input.kind === 'observation') return []
  if (!input.sourceId) throw new Error('Missing memory source')
  if (input.kind === 'correction' && input.correctionFeedback?.trim()) {
    return [{ file: 'memory' as const, key: `operator-correction-${input.revision}`, text: input.correctionFeedback }]
  }
  if (input.kind === 'edited' && input.originalDraft !== undefined && input.editedText?.trim()) {
    return [{ file: 'notes' as const, key: 'operator-edit', text: `Operator wording preference for this conversation

Original draft:
${input.originalDraft}

Operator's edited reply:
${input.editedText}` }]
  }
  throw new Error('Missing operator feedback')
}

/** A projection path resolves to an unmanaged file or an unexpected directory entry. */
class ForeignProjection extends Error {}
function projectionError(error: unknown): ProjectionIssue['error'] {
  if (error instanceof ForeignProjection) return 'foreign'
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS' ? 'permission' : 'write'
}
const marker = '<!-- Managed by dsh-superagent -->'
const content = (entry: Entry) => entry.text.replace(/\r\n?/g, '\n').split('\n').map(line => `> ${line}`).join('\n')
const label = (value: string) => JSON.stringify(value).replace(/[<>&]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
const segment = (value: string) => encodeURIComponent(value).replace(/\./g, '%2E')
const notePath = (input: MemoryInput) => `notes/${segment(input.account)}/${segment(input.conversation)}/${new Date(input.sourceAt).toISOString().slice(0, 10)}.md`
const entryKey = (entry: Entry) => JSON.stringify([entry.path, entry.account, entry.conversation, entry.person, entry.key])
const viewText = (rows: Entry[]) => rows.map(entry =>
  `### ${entry.key}\n\n${content(entry)}\n\nSource ${label(entry.source)} · ${new Date(entry.at).toISOString()} · revision ${entry.revision} · version ${entry.version} · visibility ${label(entry.conversation)}`).join('\n\n')
function markdown(path: string, rows: Entry[]) {
  const heading = path === 'memory.md' ? 'Writing preferences' : path === 'people.md' ? 'People' : 'Conversation notes'
  const groups = Map.groupBy(rows, entry => JSON.stringify([entry.account, entry.conversation, entry.person]))
  return `${marker}\n# ${heading}\n${[...groups.values()].map(group => {
    const { account, conversation, person } = group[0]!
    return `\n## ${label(account)} / ${label(conversation)}${person ? ` / ${label(person)}` : ''}\n\n${viewText(group)}\n`
  }).join('')}`
}

async function syncDirectory(path: string) {
  const directory = await open(path, 'r')
  try { await directory.sync() } finally { await directory.close() }
}

/**
 * The root's SQLite ledger is the source of committed snapshots. A durable journal
 * records one complete update before any Markdown is replaced. Readers see the old
 * version until all projections are on disk and the journal is committed.
 */
export class Memory {
  readonly root: string
  private readonly ledger: DatabaseSync
  private readonly generate: Generate

  constructor(path = defaultMemoryRoot(), generate: Generate) {
    this.generate = generate
    mkdirSync(path, { recursive: true, mode: 0o700 })
    this.root = realpathSync(path)
    this.ledger = new DatabaseSync(join(this.root, '.ledger.sqlite'))
    try {
      this.ledger.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = FULL;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS history (
          id TEXT PRIMARY KEY, scope TEXT, revision INTEGER, meta TEXT, state TEXT, UNIQUE(scope, revision)
        );
        CREATE TABLE IF NOT EXISTS workspace_blocked (scope TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS workspace_pending (scope TEXT PRIMARY KEY, value TEXT, blocked INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS skill_refs (id TEXT PRIMARY KEY, channel TEXT, value TEXT);
        CREATE TABLE IF NOT EXISTS entry (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS job (
          id TEXT PRIMARY KEY, account TEXT NOT NULL, conversation TEXT NOT NULL, version INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS job_scope ON job(account, conversation, version);
        CREATE TABLE IF NOT EXISTS journal (only_row INTEGER PRIMARY KEY CHECK (only_row = 1), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pending (
          id TEXT PRIMARY KEY, version INTEGER NOT NULL, account TEXT NOT NULL, conversation TEXT NOT NULL,
          value TEXT NOT NULL, issues TEXT NOT NULL DEFAULT '[]'
        );
        COMMIT;
      `)
    } catch (error) {
      this.ledger.close()
      throw error
    }
  }
  close() { this.ledger.close() }

  blockedWorkspaces() {
    return Number(this.ledger.prepare(`SELECT COUNT(*) AS n FROM
      (SELECT scope FROM workspace_blocked UNION SELECT scope FROM workspace_pending WHERE blocked=1)`).get()?.n)
  }
  references<T>(channel: string) {
    return this.ledger.prepare('SELECT value FROM skill_refs WHERE channel=? ORDER BY rowid').all(channel)
      .map(row => JSON.parse(String(row.value)) as T)
  }
  reference(channel: string, id: string, metadata?: object) {
    if (metadata) this.ledger.prepare(`INSERT INTO skill_refs VALUES(?,?,?)
      ON CONFLICT(id) DO UPDATE SET value=excluded.value WHERE channel=excluded.channel`).run(id, channel, JSON.stringify(metadata))
    else this.ledger.prepare('DELETE FROM skill_refs WHERE id=? AND channel=?').run(id, channel)
  }

  workspace(scope: string, id?: string): Workspace {
    scopeSchema.parse(scope)
    const row = id === undefined
      ? this.ledger.prepare('SELECT state FROM history WHERE scope=? ORDER BY revision DESC LIMIT 1').get(scope)
      : this.ledger.prepare('SELECT state FROM history WHERE scope=? AND id=?').get(scope, id)
    if (!row && id !== undefined) throw new MemoryConflict('missing_snapshot')
    return row ? JSON.parse(String(row.state)) as Workspace : empty()
  }
  history(scope: string) {
    return this.ledger.prepare('SELECT meta FROM history WHERE scope=? ORDER BY revision DESC').all(scopeSchema.parse(scope))
      .map(row => JSON.parse(String(row.meta)) as Snapshot)
  }
  async change(scope: string, base: number | undefined, actor: string, summary: string,
    update: (copy: Workspace) => void | Promise<void>) {
    return this.withLock(new AbortController().signal, async signal => {
      await this.resume(scope, signal)
      const previous = this.workspace(scope)
      if (base !== undefined && previous.revision !== base) throw new MemoryConflict('stale_revision')
      const next = structuredClone(previous)
      await update(next)
      const change = snapshot(scope, previous, next, actor, summary)
      // Check every projection first. Foreign bytes must never be displaced by a partial write.
      try { for (const path of Object.keys(change.files)) await this.destination(path) }
      catch {
        this.ledger.prepare('INSERT OR IGNORE INTO workspace_blocked VALUES(?)').run(scope)
        throw new ProjectionBlocked('blocked')
      }
      signal.throwIfAborted()
      this.ledger.prepare('INSERT INTO workspace_pending(scope,value) VALUES(?,?)').run(scope, JSON.stringify(change))
      await this.resume(scope, signal)
      return next
    })
  }
  private async resume(scope: string, signal: AbortSignal) {
    const row = this.ledger.prepare('SELECT value FROM workspace_pending WHERE scope=?').get(scope)
    if (!row) return
    const { files, meta, next } = JSON.parse(String(row.value)) as ReturnType<typeof snapshot>
    try {
      for (const [path, data] of Object.entries(files)) {
        signal.throwIfAborted()
        await this.writeProjection(await this.destination(path), marker + '\n' + data + '\n', signal)
      }
    } catch {
      this.ledger.prepare('UPDATE workspace_pending SET blocked=1 WHERE scope=?').run(scope)
      throw new ProjectionBlocked('blocked')
    }
    signal.throwIfAborted()
    this.ledger.exec('BEGIN IMMEDIATE')
    try {
      this.ledger.prepare('INSERT INTO history VALUES(?,?,?,?,?)').run(meta.id, scope, next.revision,
        JSON.stringify(meta), JSON.stringify(next))
      this.ledger.prepare('DELETE FROM workspace_blocked WHERE scope=?').run(scope)
      this.ledger.prepare('DELETE FROM workspace_pending WHERE scope=?').run(scope)
      this.ledger.exec('COMMIT')
    } catch (error) { this.ledger.exec('ROLLBACK'); throw error }
  }

  private entries(): Entry[] {
    return this.ledger.prepare('SELECT value FROM entry ORDER BY key').all().map(row => JSON.parse(String(row.value)) as Entry)
  }

  snapshot(scope: MemoryContext, budget = 24_000): MemorySnapshot {
    this.ledger.exec('BEGIN')
    try {
      const version = Number(this.ledger.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM job WHERE account=? AND conversation=?').get(scope.account, scope.conversation)?.version)
      const rows = this.entries().filter(entry => entry.account === scope.account && entry.conversation === scope.conversation &&
        (!entry.person || scope.participants.includes(entry.person)))
        .sort((a, b) => b.priority - a.priority || b.version - a.version)
      let remaining = budget
      const sourceIds = new Set<string>()
      const take = (entries: Entry[]) => {
        const selected: Entry[] = []
        for (const entry of entries) {
          let candidate = entry
          let chars = viewText([candidate]).length + 2
          if (chars > remaining && !selected.length && remaining >= 1000 && entry.text.length >= 400) {
            const limit = Math.floor(remaining / 8)
            candidate = { ...entry, text: entry.text.slice(0, limit) + '\n[…]\n' + entry.text.slice(-limit) }
            chars = viewText([candidate]).length + 2
          }
          if (chars > remaining) continue
          remaining -= chars
          selected.push(candidate)
          sourceIds.add(entry.source)
        }
        return viewText(selected)
      }
      const memoryMd = take(rows.filter(entry => entry.file === 'memory'))
      const peopleMd = take(rows.filter(entry => entry.file === 'people'))
      const notes = [...Map.groupBy(rows.filter(entry => entry.file === 'notes'), entry => entry.path)]
        .map(([path, group]) => ({ path, content: take(group) })).filter(note => note.content)
      return { version, memoryMd, peopleMd, notes, sourceIds: [...sourceIds] }
    } finally { this.ledger.exec('ROLLBACK') }
  }

  version(id: string): number | undefined {
    const done = this.ledger.prepare('SELECT version FROM job WHERE id = ?').get(id)
    return done ? Number(done.version) : undefined
  }

  projections(scope: Pick<MemoryContext, 'account' | 'conversation'>): ProjectionIssue[] {
    const rows = this.ledger.prepare('SELECT id, issues FROM pending WHERE account=? AND conversation=? ORDER BY version')
      .all(scope.account, scope.conversation)
    return rows.flatMap(row => (JSON.parse(String(row.issues)) as FileIssue[]).map(issue => ({ id: String(row.id), ...issue })))
  }

  blockedCount(account: string) {
    return Number(this.ledger.prepare("SELECT COUNT(*) AS count FROM pending WHERE account=? AND issues!='[]'").get(account)?.count ?? 0)
  }

  recover(signal: AbortSignal) {
    return this.withLock(signal, async scoped => {
      await this.recoverPending(scoped)
      for (const row of this.ledger.prepare('SELECT scope FROM workspace_pending').all()) {
        try { await this.resume(String(row.scope), scoped) }
        catch (error) { if (!(error instanceof ProjectionBlocked)) throw error }
      }
    })
  }

  retryProjection(scope: Pick<MemoryContext, 'account' | 'conversation'>, id: string, signal: AbortSignal) {
    return this.withLock(signal, async scoped => {
      const row = this.ledger.prepare("SELECT value FROM pending WHERE id=? AND account=? AND conversation=? AND issues!='[]'")
        .get(id, scope.account, scope.conversation)
      if (!row) return false
      await this.project(JSON.parse(String(row.value)) as Journal, scoped)
      return true
    })
  }

  private async withLock<T>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const guard = new AbortController()
    const scoped = AbortSignal.any([signal, guard.signal])
    const release = await lock(this.root, { stale: 30_000, update: 5000,
      retries: { retries: 120, minTimeout: 200, maxTimeout: 500, factor: 1.2 },
      onCompromised: cause => guard.abort(cause) })
    try {
      scoped.throwIfAborted()
      return await work(scoped)
    } finally {
      await release().catch(error => { if (!guard.signal.aborted) throw error })
    }
  }

  /** Extract and journal under the canonical root's cross-process lock. */
  apply(id: string, input: MemoryInput, signal: AbortSignal): Promise<number> {
    return this.withLock(signal, async scoped => {
      await this.recoverPending(scoped, id)
      const done = this.version(id)
      if (done !== undefined) return done
      if (this.ledger.prepare('SELECT 1 FROM pending WHERE id = ?').get(id)) throw new ProjectionBlocked()
      const result = proposal.parse(await this.generate(input.kind, { ...input, committedMemory: this.snapshot(input, 4000) }, scoped))
      scoped.throwIfAborted()
      const version = Number(this.ledger.prepare(`SELECT MAX(
        (SELECT COALESCE(MAX(version), 0) FROM job), (SELECT COALESCE(MAX(version), 0) FROM pending)) + 1 AS version`).get()?.version)
      const previous = new Map(this.entries().map(entry => [entryKey(entry), entry]))
      const entries = new Map<string, Entry>()
      const add = (proposed: typeof result.entries[number], sourceSpecific = false) => {
        const path = proposed.file === 'notes' ? notePath(input) : `${proposed.file}.md`
        const entry: Entry = { ...proposed, account: input.account, conversation: input.conversation, path, source: input.sourceId,
          key: proposed.file === 'notes' || sourceSpecific ? `${proposed.key} / ${label(input.sourceId)}` : proposed.key,
          at: input.sourceAt, revision: input.revision, version, person: proposed.file === 'people' ? input.peerInfo.id : '',
          priority: priority[input.kind] }
        const key = entryKey(entry)
        if (mayReplace(previous.get(key), entry)) entries.set(key, entry)
      }
      for (const proposed of result.entries) {
        if (input.kind === 'observation' && proposed.file === 'memory') continue
        if (proposed.file === 'people' && !input.participants.includes(input.peerInfo.id)) continue
        add(proposed)
      }
      if (!entries.size) for (const record of fallback(input)) add(record, true)
      const journal = { id, version, account: input.account, conversation: input.conversation, entries: [...entries.values()] }
      this.ledger.prepare('INSERT INTO pending(id,version,account,conversation,value) VALUES (?,?,?,?,?)')
        .run(id, version, input.account, input.conversation, JSON.stringify(journal))
      if (!await this.project(journal, scoped)) throw new ProjectionBlocked()
      return version
    })
  }

  private async recoverPending(signal: AbortSignal, applying?: string) {
    // Import journals written by the previous release with the same filesystem lock it used to write them.
    this.ledger.exec(`
      BEGIN IMMEDIATE;
      INSERT OR IGNORE INTO pending(id, version, account, conversation, value)
        SELECT json_extract(value, '$.id'), json_extract(value, '$.version'),
          json_extract(value, '$.account'), json_extract(value, '$.conversation'), value FROM journal;
      DELETE FROM journal;
      COMMIT;
    `)
    // A normal job may replay an interrupted write. Known failures on other jobs
    // stay pending until an explicit retry or startup recovery.
    const queue = applying === undefined
      ? this.ledger.prepare('SELECT value FROM pending ORDER BY version, id').all()
      : this.ledger.prepare("SELECT value FROM pending WHERE issues='[]' OR id=? ORDER BY version, id").all(applying)
    for (const { value } of queue) {
      const journal = JSON.parse(String(value)) as Journal
      await this.project(journal, signal)
    }
  }

  private async project(journal: Journal, signal: AbortSignal) {
    const rows = new Map(this.entries().map(entry => [entryKey(entry), entry]))
    // A later job may already have committed a newer revision to a healthy file in this journal.
    const accepted = journal.entries.filter(entry => mayReplace(rows.get(entryKey(entry)), entry))
    for (const entry of accepted) rows.set(entryKey(entry), entry)
    const issues: FileIssue[] = []
    const destinations = new Map<string, string>()
    for (const path of pathsOf(journal)) {
      signal.throwIfAborted()
      try { destinations.set(path, await this.destination(path)) }
      catch (error) { issues.push({ path, error: projectionError(error) }) }
    }
    if (!issues.length) {
      for (const [path, destination] of destinations) {
        signal.throwIfAborted()
        try { await this.writeProjection(destination, markdown(path, [...rows.values()].filter(entry => entry.path === path)), signal) }
        catch (error) { signal.throwIfAborted(); issues.push({ path, error: projectionError(error) }); break }
      }
    }
    if (issues.length) {
      this.ledger.prepare('UPDATE pending SET issues = ? WHERE id = ?').run(JSON.stringify(issues), journal.id)
      return false
    }
    signal.throwIfAborted()
    this.ledger.exec('BEGIN IMMEDIATE')
    try {
      const put = this.ledger.prepare('INSERT INTO entry VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      for (const entry of accepted) put.run(entryKey(entry), JSON.stringify(entry))
      const nextVersion = Number(this.ledger.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS version FROM job').get()?.version)
      this.ledger.prepare('INSERT INTO job VALUES (?, ?, ?, ?)').run(journal.id, journal.account, journal.conversation, Math.max(journal.version, nextVersion))
      this.ledger.prepare('DELETE FROM pending WHERE id = ?').run(journal.id)
      this.ledger.exec('COMMIT')
    } catch (error) { this.ledger.exec('ROLLBACK'); throw error }
    return true
  }

  private async writeProjection(destination: string, value: string, signal: AbortSignal) {
    const temporary = join(dirname(destination), `.memory-${randomUUID()}.tmp`)
    try {
      const file = await open(temporary, 'wx', 0o600)
      try { await file.writeFile(value); await file.sync() } finally { await file.close() }
      signal.throwIfAborted()
      await this.destination(relative(this.root, destination))
      signal.throwIfAborted()
      await rename(temporary, destination)
      await syncDirectory(dirname(destination))
    } finally { await rm(temporary, { force: true }) }
  }

  private async destination(path: string) {
    const parts = path.split('/')
    const file = parts.pop()!
    if (!parts.every(part => !!part && part !== '.' && part !== '..') || !file.endsWith('.md')) throw new Error('Invalid memory path')
    let directory = this.root
    for (const part of parts) {
      const parent = directory
      directory = join(parent, part)
      try { await mkdir(directory, { mode: 0o700 }); await syncDirectory(parent) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
      if (!(await lstat(directory)).isDirectory()) throw new ForeignProjection()
    }
    const destination = join(directory, file)
    try {
      if (!(await lstat(destination)).isFile() || !(await readFile(destination, 'utf8')).startsWith(marker + '\n')) {
        throw new ForeignProjection()
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    return destination
  }
}
