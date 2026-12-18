import { parseMemoryMd } from './memory-ops.ts'
import { parseSoul } from './soul-store.ts'
import type { AccountMemoryStore } from './store.ts'
import type { TopicStore } from './topic-store.ts'

export interface ComposeInput {
  conversationTitle?: string
  recentText?: string
  skillsXml: string
  tokenBudget?: number
}

export interface ComposedPrompt {
  xml: string
  approxTokens: number
  matchedTopics: string[]
  sources: string[]
  revision: number
  soulSha256: string
  availableSkills: string
}

const PATH_PATTERN = /https?:\/\/[^\s<>"'`，。；！？\]\)]+|(?:file:\/\/|\b[A-Za-z]:[\\/]|~\/|\/(?:Users|home|private|tmp|var|opt|etc|root|Volumes|Applications|Library|mnt|usr|srv|data|workspace)\/|(?<![\w/:])\/(?=[^/\s]+\/))[^\s<>"'`，。；！？\]\)]*(?:(?:[ \t]+[^\s/:~<>"'`，。；！？\]\)\p{Script=Han}]+){1,4}(?=[\\/])[^\s<>"'`，。；！？\]\)]*)*(?:[ \t]+[^\s/:~<>"'`，。；！？\]\)\p{Script=Han}]+\.[A-Za-z0-9]{1,8})?/giu

/** Redact all local filesystem paths (including macOS paths with spaces) while preserving http(s) URLs. */
export function redactPaths(text: string): string {
  return text.replace(PATH_PATTERN, value => (/^https?:/i.test(value) ? value : '[path]'))
}

/** Redact local paths and escape XML special characters. */
export function escapeXml(text: string): string {
  return redactPaths(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/** Pure, read-only prompt composer for `<soul>`, `<memory>`, `<topic-index>`, `<topic-excerpt>`, and `<available-skills>`. */
export class PromptComposer {
  constructor(
    private readonly store: AccountMemoryStore,
    private readonly topics: TopicStore,
  ) {}

  compose(input: ComposeInput): ComposedPrompt {
    const budget = Math.max(2000, Math.min(input.tokenBudget ?? 16_000, 32_000))
    const account = this.store.readAccount()
    const soul = parseSoul(account.soul, account.revision)
    const entries = parseMemoryMd(account.memoryMd)
    const topicList = this.topics.list()
    const query = [input.conversationTitle ?? '', input.recentText ?? ''].filter(Boolean).join('\n')
    const excerpts = query.trim() ? this.topics.matchExcerpts(query, Math.min(4000, Math.floor(budget * 0.35))) : []

    const soulBody = soul.raw.trim().slice(0, 2000)
    const memoryLines = entries.map(item =>
      `- ${item.date} ${item.text}${item.topic ? ` [→ ${item.topic}]` : ''}`)
    const indexLines = topicList.map(item =>
      `- ${item.file}${item.summary ? `: ${item.summary}` : ''}`)

    const blocks: string[] = []
    let remaining = budget

    const pushBlock = (block: string) => {
      if (block.length <= remaining) {
        blocks.push(block)
        remaining -= block.length + 1
      }
    }

    pushBlock(`<soul revision="${account.revision}">${soulBody ? '\n' + escapeXml(soulBody) + '\n' : ''}</soul>`)

    const selectedMem: string[] = []
    let memChars = 0
    const memCap = Math.max(1000, Math.floor(remaining * 0.55))
    for (const line of memoryLines) {
      const escaped = escapeXml(line)
      if (memChars + escaped.length + 1 > memCap) break
      selectedMem.push(escaped)
      memChars += escaped.length + 1
    }
    pushBlock(`<memory count="${selectedMem.length}">${selectedMem.length ? '\n' + selectedMem.join('\n') + '\n' : ''}</memory>`)

    const indexText = indexLines.map(escapeXml).join('\n')
    pushBlock(`<topic-index>${indexText ? '\n' + indexText + '\n' : ''}</topic-index>`)

    const matchedTopics: string[] = []
    for (const item of excerpts) {
      const escaped = escapeXml(item.excerpt)
      const tag = `<topic-excerpt topic="${escapeXml(item.topic)}">\n${escaped}\n</topic-excerpt>`
      if (tag.length <= remaining) {
        blocks.push(tag)
        remaining -= tag.length + 1
        matchedTopics.push(item.topic)
      }
    }

    if (input.skillsXml.trim()) blocks.push(input.skillsXml.trim())
    const xml = blocks.join('\n')

    const sources: string[] = []
    if (soulBody) sources.push('SOUL.md')
    if (selectedMem.length) sources.push('MEMORY.md')
    for (const topic of matchedTopics) sources.push(`memory/${topic}`)

    return {
      xml,
      approxTokens: Math.ceil(xml.length / 2.6),
      matchedTopics,
      sources,
      revision: account.revision,
      soulSha256: soul.sha256,
      availableSkills: input.skillsXml,
    }
  }
}
