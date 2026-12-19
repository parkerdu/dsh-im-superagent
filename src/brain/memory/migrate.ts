import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { exportLedger } from './upgrade.ts'
import { DatabaseSync } from 'node:sqlite'
import { formatMemoryMd, parseMemoryMd, todayIso, type MemoryEntry } from './memory-ops.ts'
import { AccountMemoryStore, MANAGED_MARKER, stripManagedHeader } from './store.ts'

export interface MigrationReport {
  migrated: boolean
  backupDir?: string
  snapshotId?: string
  counts?: { soulLines: number; memoryEntries: number; topics: number; unmanagedPreserved: number }
}

interface ManifestItem { path: string; sha256: string }
interface MigrationReceipt {
  version: 2
  backupDir: string
  migratedAt: number
  snapshotId: string
  managedFiles: ManifestItem[]
  unmanagedFiles: ManifestItem[]
}

const RECEIPT = '.migrated-v2.json'
const sha256Buf = (buf: Buffer) => createHash('sha256').update(buf).digest('hex')
const isManaged = (filePath: string) => {
  try { return lstatSync(filePath).isFile() && readFileSync(filePath, 'utf8').startsWith(MANAGED_MARKER + '\n') }
  catch { return false }
}

function walkFiles(dir: string, base: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, base, out)
    else if (entry.isFile()) out.push(relative(base, full))
  }
  return out
}

function exactRootFiles(root: string): Set<string> {
  return new Set(existsSync(root) ? readdirSync(root) : [])
}

function readLegacySqlite(root: string) {
  const dbPath = join(root, '.ledger.sqlite')
  const entries: { file: string; key: string; text: string; at: number }[] = []
  const workspaces: { rules: { text: string; enabled: boolean; title?: string }[]; notes: Record<string, string> }[] = []
  if (!existsSync(dbPath)) return { entries, workspaces }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => String(r.name)))
    if (tables.has('entry')) {
      for (const row of db.prepare('SELECT value FROM entry ORDER BY key').all()) {
        try { entries.push(JSON.parse(String(row.value))) } catch { /* skip malformed */ }
      }
    }
    if (tables.has('history')) {
      const scopes = db.prepare('SELECT DISTINCT scope FROM history').all().map(r => String(r.scope))
      for (const scope of scopes) {
        const latest = db.prepare('SELECT state FROM history WHERE scope = ? ORDER BY revision DESC LIMIT 1').get(scope)
        if (!latest) continue
        try { workspaces.push(JSON.parse(String(latest.state))) } catch { /* skip malformed */ }
      }
    }
  } finally { db.close() }
  return { entries, workspaces }
}

export function detectLegacy(root: string): boolean {
  if (!existsSync(root)) return false
  if (existsSync(join(root, '.ledger.sqlite'))) return true
  if (existsSync(join(root, RECEIPT))) return false
  const top = exactRootFiles(root)
  if (top.has('memory-workspace')) return true
  if ((top.has('memory.md') && isManaged(join(root, 'memory.md')))
    || (top.has('people.md') && isManaged(join(root, 'people.md')))
    || top.has('notes')) return true
  return false
}

function timestampTag(now = Date.now()) {
  const d = new Date(now)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function pushUnique(target: string[], raw: string) {
  const clean = raw.replace(/\r?\n+/g, ' ').trim()
  if (clean && !target.includes(clean)) target.push(clean)
}

function verifyBackup(backupDir: string, items: readonly ManifestItem[]) {
  for (const item of items) {
    const src = join(backupDir, item.path)
    if (!existsSync(src)) throw new Error(`missing_backup_file:${item.path}`)
    if (sha256Buf(readFileSync(src)) !== item.sha256) throw new Error(`corrupt_backup_file:${item.path}`)
  }
}

function restoreNonSqliteFromBackup(root: string, backupDir: string, items: readonly ManifestItem[], createdTopics: readonly string[]) {
  verifyBackup(backupDir, items)
  for (const file of ['SOUL.md', 'MEMORY.md']) {
    const abs = join(root, file)
    if (existsSync(abs) && isManaged(abs)) rmSync(abs, { force: true })
  }
  for (const topic of createdTopics) {
    const abs = join(root, 'memory', topic)
    if (existsSync(abs) && isManaged(abs)) rmSync(abs, { force: true })
  }
  for (const item of items) {
    if (item.path === '.ledger.sqlite') continue
    const dest = join(root, item.path)
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
    cpSync(join(backupDir, item.path), dest)
  }
}

/** Lossless legacy M0/M1 migration: cold backup + verified manifest.sha256 + atomic commit before cleanup. */
export async function migrateLegacyMemory(store: AccountMemoryStore): Promise<MigrationReport> {
  const root = store.root
  if (!detectLegacy(root)) return { migrated: false }
  return store.withLock(new AbortController().signal, async signal => {
    if (!detectLegacy(root)) return { migrated: false }
    const upgraded = exportLedger(store)
    if (upgraded) return upgraded
    return migrateWorkspace(store, signal)
  })
}

async function migrateWorkspace(store: AccountMemoryStore, signal: AbortSignal): Promise<MigrationReport> {
  const root = store.root

  const top = exactRootFiles(root)
  const managedFiles: ManifestItem[] = []
  const unmanagedFiles: ManifestItem[] = []
  const backupName = `.legacy-backup-${timestampTag()}`
  const backupDir = join(root, backupName)
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })

  const candidatePaths: string[] = []
  if (top.has('memory-workspace')) candidatePaths.push(...walkFiles(join(root, 'memory-workspace'), root))
  if (top.has('notes')) candidatePaths.push(...walkFiles(join(root, 'notes'), root))
  for (const name of ['memory.md', 'people.md']) if (top.has(name)) candidatePaths.push(name)
  if (top.has('.ledger.sqlite')) candidatePaths.push('.ledger.sqlite')

  const noteContents: { people: string[]; projects: string[]; workflows: string[]; journal: string[] } = {
    people: [], projects: [], workflows: [], journal: [],
  }
  const principles: string[] = []
  const nevers: string[] = []
  const memEntries: Omit<MemoryEntry, 'id'>[] = []

  for (const rel of [...new Set(candidatePaths)].sort()) {
    const abs = join(root, rel)
    if (!existsSync(abs) || !lstatSync(abs).isFile()) continue
    const buf = readFileSync(abs)
    const digest = sha256Buf(buf)
    if (rel === '.ledger.sqlite' || isManaged(abs)) {
      const dest = join(backupDir, rel)
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
      cpSync(abs, dest)
      managedFiles.push({ path: rel, sha256: digest })
    } else {
      unmanagedFiles.push({ path: rel, sha256: digest })
    }
  }
  writeFileSync(join(backupDir, 'manifest.sha256'),
    managedFiles.map(item => `${item.sha256}  ${item.path}`).join('\n') + (managedFiles.length ? '\n' : ''), { mode: 0o600 })
  verifyBackup(backupDir, managedFiles)

  const { entries: m0Entries, workspaces: m1Workspaces } = readLegacySqlite(root)
  for (const item of m0Entries) {
    const date = todayIso(item.at || Date.now())
    if (item.file === 'memory') memEntries.push({ date, text: item.text, source: 'migration' })
    else if (item.file === 'people') noteContents.people.push(`- ${item.key}: ${item.text}`)
    else noteContents.journal.push(`- ${date} ${item.key}: ${item.text}`)
  }
  for (const ws of m1Workspaces) {
    for (const rule of ws.rules ?? []) {
      if (!rule.enabled) continue
      const text = rule.text.trim()
      if (/禁止|不得|不要说|绝不|严禁|不能|never|forbid/i.test(text)) pushUnique(nevers, text)
      else pushUnique(principles, text)
      noteContents.workflows.push(`- ${rule.title ? `${rule.title}：` : ''}${text}`)
    }
    const notes = ws.notes ?? {}
    if (notes['style.md']?.trim()) pushUnique(principles, notes['style.md'])
    if (notes['group-prompt.md']?.trim()) pushUnique(principles, notes['group-prompt.md'])
    if (notes['MEMORY.md']?.trim()) {
      for (const entry of parseMemoryMd(notes['MEMORY.md'])) memEntries.push({ ...entry, source: 'migration' })
    }
    if (notes['people.md']?.trim()) noteContents.people.push(notes['people.md'].trim())
    for (const key of ['knowledge.md', 'channels.md']) if (notes[key]?.trim()) noteContents.projects.push(notes[key]!.trim())
    for (const key of ['examples.md', 'work-log.md']) if (notes[key]?.trim()) noteContents.journal.push(notes[key]!.trim())
  }
  for (const item of managedFiles) {
    if (!item.path.endsWith('.md') || item.path.includes('.snapshots/')) continue
    const body = stripManagedHeader(readFileSync(join(root, item.path), 'utf8')).trim()
    if (!body) continue
    const base = item.path.split('/').at(-1)!
    if (item.path === 'memory.md') {
      for (const entry of parseMemoryMd(body)) memEntries.push({ ...entry, source: 'migration' })
      continue
    }
    if (item.path === 'people.md') { noteContents.people.push(body); continue }
    if (item.path.startsWith('notes/')) { noteContents.journal.push(body); continue }
    if (!item.path.startsWith('memory-workspace/')) continue
    if (item.path.includes('/notes/rules/')) {
      for (const block of body.split(/\n(?=##\s+)/)) {
        const lines = block.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('## ') && !l.startsWith('{'))
        for (const text of lines) {
          if (/禁止|不得|不要说|绝不|严禁|不能|never|forbid/i.test(text)) pushUnique(nevers, text)
          else pushUnique(principles, text)
          noteContents.workflows.push(`- ${text}`)
        }
      }
    } else if (base === 'MEMORY.md') {
      for (const entry of parseMemoryMd(body)) memEntries.push({ ...entry, source: 'migration' })
    } else if (base === 'style.md' || base === 'group-prompt.md') {
      pushUnique(principles, body)
    } else if (base === 'people.md') {
      noteContents.people.push(body)
    } else if (base === 'knowledge.md' || base === 'channels.md') {
      noteContents.projects.push(body)
    } else if (base === 'examples.md' || base === 'work-log.md') {
      noteContents.journal.push(body)
    }
  }

  const seenMem = new Set<string>()
  const dedupedMem = memEntries.filter(entry => {
    const key = entry.text.replace(/\r?\n+/g, ' ').trim()
    if (!key || seenMem.has(key)) return false
    seenMem.add(key)
    return true
  }).sort((a, b) => b.date.localeCompare(a.date))

  const soulSections: string[] = []
  if (principles.length || nevers.length) {
    soulSections.push('# 灵魂', '', '## 我是谁', '', '## 工作方式', ...principles.map(p => `- ${p}`), '', '## 绝不越界', ...nevers.map(n => `- ${n}`))
  }
  const soulText = soulSections.length ? soulSections.join('\n') + '\n' : ''
  const topics: Record<string, string> = {}
  for (const [slug, chunks] of Object.entries(noteContents)) {
    const joined = [...new Set(chunks.map(c => c.trim()).filter(Boolean))].join('\n\n')
    if (joined) topics[`${slug}.md`] = joined + '\n'
  }

  // Never delete legacy files before commit succeeds; auto-restore from cold backup on any failure.
  let snapshotId = ''
  try {
    const committed = await store.commitLocked(signal, 'migration', undefined, '从旧版记忆无损迁移', draft => {
      if (soulText) draft.soul = soulText
      draft.memoryMd = formatMemoryMd(dedupedMem)
      draft.topics = topics
    })
    snapshotId = committed.snapshotId
    const receipt: MigrationReceipt = {
      version: 2, backupDir: backupName, migratedAt: Date.now(), snapshotId, managedFiles, unmanagedFiles,
    }
    writeFileSync(join(root, RECEIPT), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 })
  } catch (error) {
    restoreNonSqliteFromBackup(root, backupDir, managedFiles, Object.keys(topics))
    rmSync(join(root, RECEIPT), { force: true })
    throw error
  }

  if (top.has('.ledger.sqlite')) rmSync(join(root, '.ledger.sqlite'))
  // Post-commit cleanup: remove obsolete M1 workspace files and normalize APFS casing for MEMORY.md.
  for (const item of managedFiles) {
    if (item.path.startsWith('memory-workspace/')) rmSync(join(root, item.path), { force: true })
  }
  if (existsSync(join(root, 'memory-workspace')) && !walkFiles(join(root, 'memory-workspace'), root).length) {
    rmSync(join(root, 'memory-workspace'), { recursive: true, force: true })
  }
  const afterRoot = exactRootFiles(root)
  if (afterRoot.has('memory.md') && !afterRoot.has('MEMORY.md')) {
    if (dedupedMem.length) renameSync(join(root, 'memory.md'), join(root, 'MEMORY.md'))
    else if (isManaged(join(root, 'memory.md'))) rmSync(join(root, 'memory.md'), { force: true })
  }

  return {
    migrated: true,
    backupDir: backupName,
    snapshotId,
    counts: {
      soulLines: principles.length + nevers.length,
      memoryEntries: dedupedMem.length,
      topics: Object.keys(topics).length,
      unmanagedPreserved: unmanagedFiles.length,
    },
  }
}

/** Verify backup manifest SHA-256 and atomically restore legacy directory state without touching unmanaged files. */
export function rollbackLegacyMigration(root: string): { restored: number } {
  const receiptPath = join(root, RECEIPT)
  if (!existsSync(receiptPath)) throw new Error('missing_migration_receipt')
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as MigrationReceipt
  const backupDir = join(root, receipt.backupDir)
  verifyBackup(backupDir, receipt.managedFiles)
  for (const file of ['SOUL.md', 'MEMORY.md']) {
    const abs = join(root, file)
    if (existsSync(abs) && isManaged(abs)) rmSync(abs, { force: true })
  }
  const memDir = join(root, 'memory')
  if (existsSync(memDir)) {
    for (const name of readdirSync(memDir)) {
      const abs = join(memDir, name)
      if (isManaged(abs)) rmSync(abs, { force: true })
    }
    if (!readdirSync(memDir).length) rmSync(memDir, { recursive: true, force: true })
  }
  rmSync(join(root, '.snapshots'), { recursive: true, force: true })
  for (const item of receipt.managedFiles) {
    const dest = join(root, item.path)
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
    cpSync(join(backupDir, item.path), dest)
  }
  rmSync(receiptPath, { force: true })
  return { restored: receipt.managedFiles.length }
}
