import { formatMemoryMd, parseMemoryMd } from './memory-ops.ts'
import { TOPIC_FILE_PATTERN } from './store.ts'

export interface OrganizeInput {
  memoryMd: string
  topics: Record<string, string>
}

export interface OrganizeResult {
  memoryMd: string
  topics: Record<string, string>
  stats: {
    deduplicatedEntries: number
    normalizedTopics: number
  }
}

function normalizeTopicContent(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const output: string[] = []
  let sectionSeen = new Set<string>()
  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    const trimmed = line.trim()
    if (/^#{1,3}\s+/.test(trimmed)) {
      sectionSeen = new Set<string>()
      if (output.length && output.at(-1) !== '') output.push('')
      output.push(trimmed)
      continue
    }
    if (!trimmed) {
      if (output.length && output.at(-1) !== '') output.push('')
      continue
    }
    if (/^[-*]\s+/.test(trimmed)) {
      const normalizedBullet = `- ${trimmed.slice(2).trim()}`
      const key = normalizedBullet.toLowerCase()
      if (sectionSeen.has(key)) continue
      sectionSeen.add(key)
      output.push(normalizedBullet)
      continue
    }
    output.push(line)
  }
  const joined = output.join('\n').trim()
  return joined ? joined + '\n' : ''
}

/**
 * Pure background organizer for MEMORY.md and memory/<topic>.md only.
 * Receives detached strings with zero filesystem, ledger, or persona access.
 */
export async function organizeMemory(input: OrganizeInput): Promise<OrganizeResult> {
  const parsed = parseMemoryMd(input.memoryMd)
  const seen = new Set<string>()
  const deduped: typeof parsed = []
  let deduplicatedEntries = 0

  for (const entry of parsed) {
    const key = entry.text.trim().toLowerCase()
    if (seen.has(key)) {
      deduplicatedEntries++
      continue
    }
    seen.add(key)
    deduped.push(entry)
  }

  deduped.sort((a, b) => b.date.localeCompare(a.date))

  const nextTopics: Record<string, string> = {}
  let normalizedTopics = 0
  for (const [file, content] of Object.entries(input.topics)) {
    if (!TOPIC_FILE_PATTERN.test(file)) throw new Error('invalid_topic')
    const normalized = file === 'archive.md' ? content : normalizeTopicContent(content)
    if (normalized !== content) normalizedTopics++
    nextTopics[file] = normalized
  }

  const nextMemoryMd = formatMemoryMd(deduped)
  return {
    memoryMd: nextMemoryMd,
    topics: nextTopics,
    stats: { deduplicatedEntries, normalizedTopics },
  }
}
