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

/** Full core documents and a title-only topic directory. */
export class PromptComposer {
  constructor(
    private readonly store: AccountMemoryStore,
    private readonly topics: TopicStore,
  ) {}

  compose(input: ComposeInput): ComposedPrompt {
    const account = this.store.readAccount()
    const soul = parseSoul(account.soul, account.revision)
    const entries = parseMemoryMd(account.memoryMd)
    const directory = this.topics.list(account.topics).map(item =>
      '- ' + item.file + ' — ' + (item.file === 'archive.md' ? '已归档的历史记忆' : item.summary || '主题笔记'))
    const blocks = [
      `<soul revision="${account.revision}">\n${escapeXml(soul.raw)}\n</soul>`,
      `<memory count="${entries.length}">\n${escapeXml(account.memoryMd)}\n</memory>`,
      `<memory-topics>\n${directory.map(escapeXml).join('\n')}\n</memory-topics>`,
    ]
    const matchedTopics: string[] = []
    if (input.skillsXml.trim()) blocks.push(input.skillsXml.trim())
    const xml = blocks.join('\n')

    const sources: string[] = []
    if (soul.raw) sources.push('SOUL.md')
    if (entries.length) sources.push('MEMORY.md')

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
