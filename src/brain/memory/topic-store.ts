import { formatMemoryMd, parseMemoryMd } from './memory-ops.ts'
import { AccountMemoryStore, MemoryConflict, TOPIC_FILE_PATTERN } from './store.ts'

export interface TopicSummary {
  file: string
  name: string
  summary: string
  size: number
}

/** Validate and normalize a topic filename to standard English `<slug>.md` (`[a-z0-9-]{1,32}.md`). */
export function normalizeTopicFile(input: string): string {
  const trimmed = input.trim().toLowerCase()
  const file = trimmed.endsWith('.md') ? trimmed : `${trimmed}.md`
  if (!TOPIC_FILE_PATTERN.test(file)) throw new MemoryConflict('invalid_topic')
  return file
}

export function summarizeTopic(content: string): string {
  return content.split(/\r?\n/).filter(line => /^#{1,3}\s+/.test(line))
    .slice(0, 3).map(line => line.replace(/^#+\s+/, '')).join('、').slice(0, 80)
}

/** Read and write only validated filenames. */
export class TopicStore {
  constructor(private readonly store: AccountMemoryStore) {}

  list(topics = this.store.readAccount().topics): TopicSummary[] {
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
    if (file === 'archive.md') throw new MemoryConflict('read_only_archive')
    const normalized = content.replace(/\r\n?/g, '\n').trimEnd()
    const body = normalized ? normalized + '\n' : ''
    const { revision } = await this.store.commit('owner', baseRevision, `更新笔记 ${file}`, draft => {
      draft.topics[file] = body
    })
    return { file, revision }
  }

  async remove(topic: string, baseRevision?: number): Promise<{ file: string; revision: number }> {
    const file = normalizeTopicFile(topic)
    if (file === 'archive.md') throw new MemoryConflict('read_only_archive')
    const { revision } = await this.store.commit('owner', baseRevision, `删除笔记 ${file}`, draft => {
      if (!(file in draft.topics)) throw new MemoryConflict('missing_topic')
      delete draft.topics[file]
      const entries = parseMemoryMd(draft.memoryMd)
      const cleaned = entries.map(entry => entry.topic === file ? { ...entry, topic: undefined } : entry)
      draft.memoryMd = formatMemoryMd(cleaned)
    })
    return { file, revision }
  }
}
