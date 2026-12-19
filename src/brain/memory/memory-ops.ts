import { archiveEntries } from './maintainer.ts'
import { createHash } from 'node:crypto'
import { AccountMemoryStore, MemoryConflict, TOPIC_FILE_PATTERN } from './store.ts'

export interface MemoryEntry {
  id: string
  date: string
  text: string
  topic?: string
  source: 'manual' | 'correction' | 'migration'
}

const DATE_LINE = /^[-*]\s+(\d{4}-\d{2}-\d{2})\s+(.+)$/
const TOPIC_REF = /\s*\[→\s*([a-z0-9-]{1,32}\.md)\]\s*$/

export function todayIso(now = Date.now()): string {
  const date = new Date(now)
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function entryId(date: string, text: string, topic: string | undefined, seen: Map<string, number>): string {
  const base = createHash('sha256').update(`${date}\0${text}\0${topic ?? ''}`, 'utf8').digest('hex').slice(0, 12)
  const count = seen.get(base) ?? 0
  seen.set(base, count + 1)
  return count ? `${base}-${count + 1}` : base
}

/** Parse MEMORY.md into newest-first single-line entries (`- YYYY-MM-DD <text> [→ topic.md]`). */
export function parseMemoryMd(md: string): MemoryEntry[] {
  const entries: MemoryEntry[] = []
  const seen = new Map<string, number>()
  for (const rawLine of md.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('<!--')) continue
    const dated = DATE_LINE.exec(line)
    let date = todayIso()
    let body = line.replace(/^[-*]\s+/, '').trim()
    if (dated) {
      date = dated[1]!
      body = dated[2]!.trim()
    }
    if (!body) continue
    let topic: string | undefined
    const ref = TOPIC_REF.exec(body)
    if (ref && TOPIC_FILE_PATTERN.test(ref[1]!)) {
      topic = ref[1]!
      body = body.slice(0, ref.index).trim()
    }
    if (!body) continue
    entries.push({
      id: entryId(date, body, topic, seen),
      date,
      text: body,
      ...(topic ? { topic } : {}),
      source: 'manual',
    })
  }
  return entries
}

/** Render entries back into clean, human-readable MEMORY.md markdown. */
export function formatMemoryMd(entries: readonly Omit<MemoryEntry, 'id'>[]): string {
  if (!entries.length) return ''
  const lines = entries.map(entry => {
    const cleanText = entry.text.replace(/\r?\n+/g, ' ').trim()
    const suffix = entry.topic && TOPIC_FILE_PATTERN.test(entry.topic) ? ` [→ ${entry.topic}]` : ''
    return `- ${entry.date} ${cleanText}${suffix}`
  })
  return `${lines.join('\n')}\n`
}

function normalizeTopicOpt(topic?: string): string | undefined {
  if (!topic?.trim()) return undefined
  const clean = topic.trim().toLowerCase()
  const file = clean.endsWith('.md') ? clean : `${clean}.md`
  if (!TOPIC_FILE_PATTERN.test(file)) throw new MemoryConflict('invalid_topic')
  return file
}

/** Atomic line-level operations over account-wide MEMORY.md. */
export class MemoryLineOps {
  constructor(private readonly store: AccountMemoryStore, private readonly now = Date.now) {}

  list(query?: string): MemoryEntry[] {
    const all = parseMemoryMd(this.store.readAccount().memoryMd)
    const q = query?.trim().toLowerCase()
    if (!q) return all
    return all.filter(entry =>
      entry.text.toLowerCase().includes(q)
      || entry.date.includes(q)
      || (entry.topic?.toLowerCase().includes(q) ?? false))
  }

  async remember(
    input: { text: string; date?: string; topic?: string; source: MemoryEntry['source'] },
    baseRevision?: number,
  ): Promise<{ revision: number; entry: MemoryEntry }> {
    const text = input.text.replace(/\r?\n+/g, ' ').trim()
    if (!text) throw new MemoryConflict('empty_memory')
    const date = input.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : todayIso(this.now())
    const topic = normalizeTopicOpt(input.topic)
    let created!: MemoryEntry
    const brief = text.length > 18 ? text.slice(0, 18) + '…' : text
    const { revision } = await this.store.commit('owner', baseRevision, `新增记忆：${brief}`, draft => {
      const existing = parseMemoryMd(draft.memoryMd)
      const deduped = existing.filter(item => item.text.trim() !== text)
      const nextList = [{ date, text, ...(topic ? { topic } : {}), source: input.source }, ...deduped]
      draft.memoryMd = formatMemoryMd(nextList)
      created = parseMemoryMd(draft.memoryMd)[0]!
      created.source = input.source
    })
    return { revision, entry: created }
  }

  async replace(
    id: string,
    text: string,
    baseRevision?: number,
    topic?: string | null,
  ): Promise<{ revision: number; entry: MemoryEntry }> {
    const clean = text.replace(/\r?\n+/g, ' ').trim()
    if (!clean) throw new MemoryConflict('empty_memory')
    const nextTopic = topic === null ? undefined : topic !== undefined ? normalizeTopicOpt(topic) : undefined
    let updated!: MemoryEntry
    const { revision } = await this.store.commit('owner', baseRevision, '编辑一条长期记忆', draft => {
      const list = parseMemoryMd(draft.memoryMd)
      const index = list.findIndex(item => item.id === id)
      if (index < 0) throw new MemoryConflict('missing_entry')
      const current = list[index]!
      const resolvedTopic = topic === undefined ? current.topic : nextTopic
      archiveEntries(draft, [current])
      list.splice(index, 1)
      list.unshift({ ...current, date: todayIso(this.now()), text: clean, topic: resolvedTopic })
      draft.memoryMd = formatMemoryMd(list)
      updated = parseMemoryMd(draft.memoryMd)[0]!
    })
    return { revision, entry: updated }
  }

  async forget(id: string, baseRevision?: number): Promise<{ revision: number }> {
    const current = this.list().find(item => item.id === id)
    const brief = current ? (current.text.length > 18 ? current.text.slice(0, 18) + '…' : current.text) : ''
    const { revision } = await this.store.commit('owner', baseRevision, brief ? `遗忘记忆：${brief}` : '遗忘一条长期记忆', draft => {
      const list = parseMemoryMd(draft.memoryMd)
      const index = list.findIndex(item => item.id === id)
      if (index < 0) throw new MemoryConflict('missing_entry')
      archiveEntries(draft, list.splice(index, 1))
      draft.memoryMd = formatMemoryMd(list)
    })
    return { revision }
  }
}
