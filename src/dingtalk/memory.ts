import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lock } from 'proper-lockfile'
import { z } from 'zod'
import type { ChatMessage, JobKind, MemorySnapshot } from './types.ts'

export const defaultMemoryRoot = () => join(homedir(), '.dsh', 'data', 'dsh-im-superagent', 'memory')
export const priority: Record<JobKind, number> = { correction: 3, edited: 2, observation: 1 }
export type Generate = (task: 'draft' | JobKind, input: unknown, signal: AbortSignal) => Promise<unknown>
type ContextMessage = Pick<ChatMessage, 'id' | 'at' | 'sender' | 'senderId' | 'text' | 'own'>
interface MemoryContext {
  account: string
  conversation: string
  participants: string[]
}
export interface MemoryInput extends MemoryContext {
  kind: JobKind
  sourceId: string
  sourceAt: number
  revision: number
  peerInfo: { id: string; name: string; kind: 'dm' | 'group' }
  conversationContext: ContextMessage[]
  originalDraft?: string
  correctionFeedback?: string
  editedText?: string
}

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
        CREATE TABLE IF NOT EXISTS entry (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS job (
          id TEXT PRIMARY KEY, account TEXT NOT NULL, conversation TEXT NOT NULL, version INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS job_scope ON job(account, conversation, version);
        CREATE TABLE IF NOT EXISTS journal (only_row INTEGER PRIMARY KEY CHECK (only_row = 1), value TEXT NOT NULL);
        COMMIT;
      `)
    } catch (error) {
      this.ledger.close()
      throw error
    }
  }
  close() { this.ledger.close() }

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
          const chars = viewText([entry]).length + 2
          if (chars > remaining) continue
          remaining -= chars
          selected.push(entry)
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

  /** Extract, validate, and commit under the canonical root's cross-process lock. */
  async apply(id: string, input: MemoryInput, signal: AbortSignal): Promise<number> {
    const guard = new AbortController()
    const scoped = AbortSignal.any([signal, guard.signal])
    const release = await lock(this.root, { stale: 30_000, update: 5000,
      retries: { retries: 120, minTimeout: 200, maxTimeout: 500, factor: 1.2 },
      onCompromised: cause => guard.abort(cause) })
    try {
      scoped.throwIfAborted()
      const interrupted = this.ledger.prepare('SELECT value FROM journal WHERE only_row = 1').get()
      if (interrupted) await this.finish(JSON.parse(String(interrupted.value)) as Journal, scoped)
      const done = this.ledger.prepare('SELECT version FROM job WHERE id = ?').get(id)
      if (done) return Number(done.version)
      const result = proposal.parse(await this.generate(input.kind, { ...input, committedMemory: this.snapshot(input, 4000) }, scoped))
      scoped.throwIfAborted()
      const version = Number(this.ledger.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS version FROM job').get()?.version)
      const previous = new Map(this.entries().map(entry => [entryKey(entry), entry]))
      const entries = new Map<string, Entry>()
      for (const proposed of result.entries) {
        if (input.kind === 'observation' && proposed.file === 'memory') continue
        if (proposed.file === 'people' && !input.participants.includes(input.peerInfo.id)) continue
        const path = proposed.file === 'notes' ? notePath(input) : `${proposed.file}.md`
        // Notes retain independent source records. Style and people keys revise existing facts within their scope.
        const entry: Entry = { ...proposed, account: input.account, conversation: input.conversation, path, source: input.sourceId,
          key: proposed.file === 'notes' ? `${proposed.key} / ${label(input.sourceId)}` : proposed.key,
          at: input.sourceAt, revision: input.revision, version, person: proposed.file === 'people' ? input.peerInfo.id : '',
          priority: priority[input.kind] }
        const key = entryKey(entry)
        const old = previous.get(key)
        if (old && (old.priority > entry.priority || old.priority === entry.priority &&
          (old.at > entry.at || old.at === entry.at && old.revision > entry.revision))) continue
        entries.set(key, entry)
      }
      // Reject a foreign projection before preparing the journal, so a bad destination cannot block later jobs.
      for (const path of new Set([...entries.values()].map(entry => entry.path))) await this.destination(path)
      scoped.throwIfAborted()
      const journal = { id, version, account: input.account, conversation: input.conversation, entries: [...entries.values()] }
      this.ledger.prepare('INSERT INTO journal VALUES (1, ?)').run(JSON.stringify(journal))
      await this.finish(journal, scoped)
      return version
    } finally {
      await release().catch(error => { if (!guard.signal.aborted) throw error })
    }
  }

  private async finish(journal: Journal, signal: AbortSignal) {
    const rows = new Map(this.entries().map(entry => [entryKey(entry), entry]))
    for (const entry of journal.entries) rows.set(entryKey(entry), entry)
    for (const path of new Set(journal.entries.map(entry => entry.path))) {
      signal.throwIfAborted()
      const destination = await this.destination(path)
      const temporary = join(dirname(destination), `.memory-${randomUUID()}.tmp`)
      try {
        const file = await open(temporary, 'wx', 0o600)
        try {
          await file.writeFile(markdown(path, [...rows.values()].filter(entry => entry.path === path)))
          await file.sync()
        } finally { await file.close() }
        signal.throwIfAborted()
        await rename(temporary, destination)
        await syncDirectory(dirname(destination))
      } finally { await rm(temporary, { force: true }) }
    }
    signal.throwIfAborted()
    this.ledger.exec('BEGIN IMMEDIATE')
    try {
      const put = this.ledger.prepare('INSERT INTO entry VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      for (const entry of journal.entries) put.run(entryKey(entry), JSON.stringify(entry))
      this.ledger.prepare('INSERT INTO job VALUES (?, ?, ?, ?)').run(journal.id, journal.account, journal.conversation, journal.version)
      this.ledger.exec('DELETE FROM journal; COMMIT')
    } catch (error) { this.ledger.exec('ROLLBACK'); throw error }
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
      if (!(await lstat(directory)).isDirectory()) throw new Error('Unexpected memory directory')
    }
    const destination = join(directory, file)
    try {
      if (!(await lstat(destination)).isFile() || !(await readFile(destination, 'utf8')).startsWith(marker + '\n')) {
        throw new Error('Memory destination is not managed by dsh-superagent')
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    return destination
  }
}
