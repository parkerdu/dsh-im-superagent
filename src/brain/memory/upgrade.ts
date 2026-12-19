import { existsSync, lstatSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { atomic, managed, target, read } from './files.ts'
import type { AccountDraft, AccountMemoryStore, AccountSnapshotMeta } from './store.ts'

/** Only the one-time importer opens the old account database. The original and sidecars stay together. */
export function exportLedger(store: AccountMemoryStore) {
  const path = join(store.root, '.ledger.sqlite')
  if (!existsSync(path)) return
  if (!lstatSync(path).isFile()) throw new Error('invalid_legacy_file')
  const db = new DatabaseSync(path, { readOnly: true })
  const converted: string[] = []
  let latest: AccountDraft | undefined
  let snapshotId: string | undefined
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
    if (tables.has('skill_refs')) {
      const imported = new Set<string>()
      for (const row of db.prepare('SELECT * FROM skill_refs').all()) {
        const channel = String(row.channel), id = String(row.id)
        if (imported.has(id) || store.references<{ id: string }>(channel).some(item => item.id === id)) continue
        store.reference(channel, id, JSON.parse(String(row.value)))
        imported.add(id)
      }
    }
    if (tables.has('account_snapshots')) {
      for (const row of db.prepare('SELECT * FROM account_snapshots ORDER BY revision').iterate()) {
        const state = JSON.parse(String(row.state)) as AccountDraft
        const meta = { id: row.id, revision: row.revision, actor: row.actor, summary: row.summary, at: row.at } as AccountSnapshotMeta
        store.importSnapshot(meta, state, latest)
        const file = meta.revision + '-' + meta.id + '.json'
        const old = read(join(store.root, '.snapshots', file))
        if (old && JSON.parse(old).meta?.id === meta.id) converted.push(file)
        latest = state
        snapshotId = meta.id
      }
    }
    if (!latest && (tables.has('entry') || tables.has('history'))) return
    if (latest) {
      const files = new Map([['SOUL.md', latest.soul], ['MEMORY.md', latest.memoryMd]])
      for (const [file, text] of Object.entries(latest.topics)) files.set('memory/' + file, text)
      for (const [rel, text] of files) {
        const dest = target(store.root, rel)
        if (dest.body === undefined) atomic(dest.path, managed(text))
      }
    }
    if (tables.has('account_pending')) {
      const pending = db.prepare('SELECT value FROM account_pending LIMIT 1').get()
      if (pending) store.importPending(JSON.parse(String(pending.value)))
    }
    if (tables.has('account_jobs')) {
      for (const row of db.prepare('SELECT id,account,conversation,source_id AS sourceId,revision FROM account_jobs').iterate()) {
        store.importJob(row as unknown as Parameters<AccountMemoryStore['importJob']>[0])
      }
    }
    if (tables.has('account_blocked_jobs')) {
      for (const row of db.prepare('SELECT id,value,issues FROM account_blocked_jobs').iterate()) {
        store.importBlocked({ ...JSON.parse(String(row.value)), issues: JSON.parse(String(row.issues))
          .map((issue: object) => ({ ...issue, id: row.id })) })
      }
    }
    if (tables.has('soul_proposals')) {
      for (const row of db.prepare('SELECT value FROM soul_proposals').iterate()) store.saveProposal(JSON.parse(String(row.value)))
    }
  } finally { db.close() }
  const backupDir = '.legacy-backup-' + Date.now()
  const dir = join(store.root, backupDir)
  mkdirSync(dir, { mode: 0o700 })
  if (converted.length) {
    mkdirSync(join(dir, '.snapshots'), { mode: 0o700 })
    for (const file of converted) renameSync(join(store.root, '.snapshots', file), join(dir, '.snapshots', file))
  }
  for (const suffix of ['-wal', '-shm', '-journal', '']) {
    if (existsSync(path + suffix)) renameSync(path + suffix, join(dir, '.ledger.sqlite' + suffix))
  }
  return { migrated: true, backupDir, snapshotId }
}
