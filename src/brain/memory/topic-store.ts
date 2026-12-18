import { formatMemoryMd, parseMemoryMd } from './memory-ops.ts'
import { AccountMemoryStore, MemoryConflict, TOPIC_FILE_PATTERN } from './store.ts'

export interface TopicSummary {
  file: string
  name: string
  summary: string
  size: number
}

export interface TopicExcerpt {
  topic: string
  excerpt: string
  score: number
}

/** Validate and normalize a topic filename to standard English `<slug>.md` (`[a-z0-9-]{1,32}.md`). */
export function normalizeTopicFile(input: string): string {
  const trimmed = input.trim().toLowerCase()
  const file = trimmed.endsWith('.md') ? trimmed : `${trimmed}.md`
  if (!TOPIC_FILE_PATTERN.test(file)) throw new MemoryConflict('invalid_topic')
  return file
}

export function summarizeTopic(content: string): string {
  const headings: string[] = []
  let firstLine = ''
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('<!--')) continue
    if (/^#{1,3}\s+/.test(line)) {
      const title = line.replace(/^#{1,3}\s+/, '').trim()
      if (title) headings.push(title)
    } else if (!firstLine) {
      firstLine = line.replace(/^[-*]\s+/, '').trim()
    }
  }
  if (headings.length) {
    const preview = headings.slice(0, 3).join('、')
    return headings.length > 3 ? `${preview}（共 ${headings.length} 项）` : preview
  }
  return firstLine.slice(0, 60)
}

function tokenize(text: string): string[] {
  const tokens = new Set<string>()
  const lower = text.toLowerCase()
  for (const match of lower.matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) tokens.add(match[0])
  for (const match of text.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const chunk = match[0]
    if (chunk.length <= 4) tokens.add(chunk)
    for (let i = 0; i <= chunk.length - 2; i++) {
      tokens.add(chunk.slice(i, i + 2))
      if (i <= chunk.length - 3) tokens.add(chunk.slice(i, i + 3))
    }
  }
  return [...tokens]
}

function splitSections(content: string): string[] {
  const sections: string[] = []
  let current: string[] = []
  for (const line of content.split(/\r?\n/)) {
    if (/^#{1,3}\s+/.test(line.trim()) && current.length) {
      sections.push(current.join('\n').trim())
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length) sections.push(current.join('\n').trim())
  return sections.filter(Boolean)
}

/** Whitelisted reader/writer and relevance extractor for `memory/<topic>.md` files. */
export class TopicStore {
  constructor(private readonly store: AccountMemoryStore) {}

  list(): TopicSummary[] {
    const { topics } = this.store.readAccount()
    return Object.entries(topics)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([file, content]) => ({
        file,
        name: file.replace(/\.md$/, ''),
        summary: summarizeTopic(content),
        size: content.length,
      }))
  }

  read(topic: string): { file: string; content: string; revision: number } {
    const file = normalizeTopicFile(topic)
    const account = this.store.readAccount()
    if (!(file in account.topics)) throw new MemoryConflict('missing_topic')
    return { file, content: account.topics[file]!, revision: account.revision }
  }

  async write(topic: string, content: string, baseRevision?: number): Promise<{ file: string; revision: number }> {
    const file = normalizeTopicFile(topic)
    const normalized = content.replace(/\r\n?/g, '\n').trimEnd()
    const body = normalized ? normalized + '\n' : ''
    const { revision } = await this.store.commit('owner', baseRevision, `更新笔记 ${file}`, draft => {
      draft.topics[file] = body
    })
    return { file, revision }
  }

  async remove(topic: string, baseRevision?: number): Promise<{ file: string; revision: number }> {
    const file = normalizeTopicFile(topic)
    const { revision } = await this.store.commit('owner', baseRevision, `删除笔记 ${file}`, draft => {
      if (!(file in draft.topics)) throw new MemoryConflict('missing_topic')
      delete draft.topics[file]
      const entries = parseMemoryMd(draft.memoryMd)
      const cleaned = entries.map(entry => entry.topic === file ? { ...entry, topic: undefined } : entry)
      draft.memoryMd = formatMemoryMd(cleaned)
    })
    return { file, revision }
  }

  matchExcerpts(queryText: string, maxChars = 4000): TopicExcerpt[] {
    const tokens = tokenize(queryText)
    if (!tokens.length) return []
    const { topics } = this.store.readAccount()
    const scored: TopicExcerpt[] = []
    for (const [file, content] of Object.entries(topics)) {
      const sections = splitSections(content)
      const matched: { section: string; score: number }[] = []
      for (const section of sections) {
        const lower = section.toLowerCase()
        let score = 0
        for (const token of tokens) {
          if (lower.includes(token)) score += token.length >= 3 ? 2 : 1
        }
        if (score >= 2) matched.push({ section, score })
      }
      if (!matched.length) continue
      matched.sort((a, b) => b.score - a.score)
      const bestScore = matched[0]!.score
      scored.push({ topic: file, excerpt: matched.map(item => item.section).join('\n\n'), score: bestScore })
    }
    scored.sort((a, b) => b.score - a.score || a.topic.localeCompare(b.topic))
    const selected: TopicExcerpt[] = []
    let remaining = maxChars
    for (const item of scored) {
      if (remaining <= 0) break
      const slice = item.excerpt.length <= remaining ? item.excerpt : item.excerpt.slice(0, remaining)
      selected.push({ ...item, excerpt: slice })
      remaining -= slice.length
    }
    return selected
  }
}
