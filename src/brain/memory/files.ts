import { randomUUID } from 'node:crypto'
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ProjectionBlocked } from '../memory-port.ts'

export const MANAGED_MARKER = '<!-- Managed by dsh-superagent -->'
export const TOPIC_FILE_PATTERN = /^[a-z0-9-]{1,32}\.md$/
export const managed = (body: string) => MANAGED_MARKER + '\n' + body

export function directory(path: string, create = false) {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && !stat.isDirectory()) throw new ProjectionBlocked('foreign')
  return !!stat
}

export function names(path: string) {
  return directory(path) ? readdirSync(path) : []
}

export function read(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || stat.nlink !== 1) throw new ProjectionBlocked('foreign')
  let fd: number
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  try { return readFileSync(fd, 'utf8') } finally { closeSync(fd) }
}

export function atomic(path: string, text: string) {
  const dir = dirname(path)
  directory(dir, true)
  const tmp = join(dir, '.acct-' + randomUUID() + '.tmp')
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx', flush: true })
    renameSync(tmp, path)
    const fd = openSync(dir, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  } finally { rmSync(tmp, { force: true }) }
}

export function target(root: string, rel: string) {
  if (rel !== 'SOUL.md' && rel !== 'MEMORY.md') {
    if (!rel.startsWith('memory/') || !TOPIC_FILE_PATTERN.test(rel.slice(7))) throw new ProjectionBlocked('invalid_topic')
    directory(join(root, 'memory'))
  }
  const path = join(root, rel)
  const raw = read(path)
  if (raw !== undefined && !raw.startsWith(managed(''))) throw new ProjectionBlocked('foreign')
  return { path, body: raw?.slice(managed('').length) }
}

export function body(root: string, rel: string) {
  try { return target(root, rel).body }
  catch (error) { if (!(error instanceof ProjectionBlocked)) throw error }
}

// Metadata is a single HTML comment. Snapshot bodies below it remain readable Markdown.
export function note(data: unknown, text = '') {
  return '<!-- ' + JSON.stringify(data).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e') + ' -->\n' + text
}
export function metadata<T>(raw: string): T {
  const end = raw.indexOf(' -->\n')
  if (!raw.startsWith('<!-- ') || end < 0) throw new ProjectionBlocked('invalid_metadata')
  return JSON.parse(raw.slice(5, end)) as T
}
