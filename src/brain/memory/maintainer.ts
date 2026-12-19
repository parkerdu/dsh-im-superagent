import { formatMemoryMd, parseMemoryMd, todayIso, type MemoryEntry } from './memory-ops.ts'
import { extractHardGuards } from './soul-store.ts'
import type { AccountDraft } from './store.ts'

const SIX_HOURS = 6 * 60 * 60 * 1000
const bytes = Buffer.byteLength
const SOUL_BYTES = 6144 - 40
const MEMORY_BYTES = 10240 - 40
const MAX_ENTRIES = 59 // Reserve one line for the ownership comment.

export function archive(draft: AccountDraft, lines: string[]) {
  if (!lines.length) return
  const date = todayIso()
  const prev = draft.topics['archive.md']?.trimEnd() ?? ''
  draft.topics['archive.md'] = (prev ? prev + '\n' : '') +
    lines.map(line => '- ' + line.replace(/^[-*]\s+/, '') + ' · moved ' + date + '\n').join('')
}
export function archiveEntries(draft: AccountDraft, entries: MemoryEntry[]) {
  archive(draft, entries.map(entry => entry.date + ' ' + entry.text + (entry.topic ? ' [→ ' + entry.topic + ']' : '')))
}

// Conservative equivalence: collapse common paraphrases and explicit key/value revisions,
// never infer a contradiction from word overlap alone.
export function canonical(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/^[-*]\s+/, '').trim()
    .replace(/(?:先说结论|先给结论|先讲结论|结论放在前面)/g, '结论先行')
    .replace(/(?:无需回复|不用回复|不必回复)/g, '不需要回复')
    .replace(/\s+/g, ' ').replace(/[。.!！]+$/, '')
}
export function keyOf(text: string) {
  const normalized = canonical(text)
  const field = /^([^:]{0,48}(?:负责人|截止日期|截止时间|联系方式|时区|称呼|语气|风格|语言|格式|owner|deadline|timezone))\s*[:=]/.exec(normalized)
  return field ? 'field:' + field[1] : normalized
}
export function oversized(draft: AccountDraft) {
  return bytes(draft.soul) > SOUL_BYTES || bytes(draft.memoryMd) > MEMORY_BYTES || draft.memoryMd.trimEnd().split('\n').length > MAX_ENTRIES
}

export function compact(draft: AccountDraft) {
  const entries = parseMemoryMd(draft.memoryMd).sort((a, b) => b.date.localeCompare(a.date))
  const kept: MemoryEntry[] = [], moved: MemoryEntry[] = []
  const keys = new Set<string>()
  let deduplicatedEntries = 0
  const staleBefore = todayIso(Date.now() - 180 * 86400_000)
  for (const entry of entries) {
    const key = keyOf(entry.text)
    if (keys.has(key)) { moved.push(entry); deduplicatedEntries++; continue }
    const next = formatMemoryMd([...kept, entry])
    const stale = kept.length >= 45 && entry.date < staleBefore && !entry.topic
    if (stale || kept.length >= MAX_ENTRIES || bytes(next) > MEMORY_BYTES || bytes(entry.text) > 1200) moved.push(entry)
    else { kept.push(entry); keys.add(key) }
  }
  draft.memoryMd = formatMemoryMd(kept)
  archiveEntries(draft, moved)
  const archived = moved.length + compactSoul(draft)
  return { deduplicatedEntries, archived }
}

export function compactSoul(draft: AccountDraft) {
  const guards = new Set(extractHardGuards(draft.soul))
  const lines = draft.soul.trimEnd().split('\n')
  const seen = new Set<string>()
  const removed: string[] = []
  const keep = lines.map(line => {
    const text = line.replace(/^[-*]\s+/, '').trim()
    if (!text || line.startsWith('#') || guards.has(text)) return true
    const key = keyOf(text)
    if (seen.has(key)) { removed.push(line); return false }
    seen.add(key)
    return true
  })
  let size = lines.reduce((sum, line, i) => sum + (keep[i] ? bytes(line) + 1 : 0), 0)
  for (let i = lines.length - 1; i >= 0 && size > SOUL_BYTES; i--) {
    const line = lines[i]!
    if (!keep[i] || line.startsWith('#') || guards.has(line.replace(/^[-*]\s+/, '').trim())) continue
    keep[i] = false
    size -= bytes(line) + 1
    if (line.trim()) removed.push(line)
  }
  if (keep.includes(false)) draft.soul = lines.filter((_, i) => keep[i]).join('\n').trimEnd() + '\n'
  archive(draft, removed)
  return removed.length
}

/** Unref the host timer and drain the current pass on shutdown. */
export class MemoryMaintainer {
  private timer?: ReturnType<typeof setInterval>
  private running?: Promise<unknown>
  constructor(private readonly run: () => Promise<unknown>, private readonly report: (error: Error) => void) {}
  start(interval = SIX_HOURS) {
    if (this.timer) return
    this.timer = setInterval(() => {
      if (!this.running) this.running = this.run().catch(() => this.report(new Error('Memory maintenance failed')))
        .finally(() => { this.running = undefined })
    }, interval)
    this.timer.unref()
  }
  async stop() {
    clearInterval(this.timer)
    this.timer = undefined
    await this.running
  }
}
