/** Single-track Orca memory extraction schema and merge helpers for background edited/observation/correction jobs. */
import { z } from 'zod'
import { priority as jobPriority, type MemoryInput } from '../memory-port.ts'
import { formatMemoryMd, parseMemoryMd, todayIso } from './memory-ops.ts'
import { redactPaths } from './prompt-composer.ts'
import type { AccountDraft } from './store.ts'

export const extractionProposalSchema = z.object({
  entries: z.array(z.object({
    file: z.enum(['memory', 'people', 'notes']),
    key: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/),
    text: z.string().trim().min(1).max(800).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f]+$/u),
  }).strict()).max(12),
}).strict()

export type ExtractedEntry = z.infer<typeof extractionProposalSchema>['entries'][number]

/** Fallback entries when the model returns an empty list for explicit operator feedback or edit learning. */
export function fallbackExtractedEntries(input: MemoryInput): ExtractedEntry[] {
  if (input.kind === 'observation') return []
  if (!input.sourceId) throw new Error('Missing memory source')
  if (input.kind === 'correction' && input.correctionFeedback?.trim()) {
    return [{ file: 'memory', key: `operator-correction-${input.revision}`, text: input.correctionFeedback.trim() }]
  }
  if (input.kind === 'dismissed') {
    const peer = input.conversationTitle || input.peerInfo.name
    return input.reason ? [{ file: 'memory', key: 'dismissal', text: `${peer} 的同类消息无需回复（no_reply）：${input.reason}` }]
      : [{ file: 'notes', key: 'dismissal', text: '本次未回复，未指定长期规则' }]
  }
  if (input.kind === 'approved') {
    const text = input.editedText ?? ''
    const shape = text.includes('\n') ? '分行说明' : text.length <= 40 ? '简短直接' : '完整说明'
    const tone = /谢谢|感谢|thank/i.test(text) ? '，表达感谢' : ''
    return [{ file: 'notes', key: 'approved-style', text: `已认可的回复风格：${shape}${tone}` }]
  }
  if ((input.kind === 'edited' || input.kind === 'self_sent') && input.originalDraft !== undefined && input.editedText?.trim()) {
    const before = input.originalDraft.replace(/\r?\n+/g, ' ').trim()
    const after = input.editedText.replace(/\r?\n+/g, ' ').trim()
    return [{
      file: 'notes',
      key: input.kind === 'self_sent' ? 'operator-self-sent' : 'operator-edit',
      text: `改稿偏好（原草稿：${before} → 人工改稿：${after}）`,
    }]
  }
  throw new Error('Missing operator feedback')
}

/** Filter raw model extraction entries according to kind and participant scope rules. */
export function selectExtractedEntries(input: MemoryInput, raw: unknown): ExtractedEntry[] {
  const parsed = extractionProposalSchema.parse(raw)
  const accepted: ExtractedEntry[] = []
  for (const proposed of parsed.entries) {
    if (input.kind === 'observation' && proposed.file === 'memory') continue
    if (proposed.file === 'people' && !input.participants.includes(input.peerInfo.id)) continue
    accepted.push(proposed)
  }
  return accepted.length ? accepted : fallbackExtractedEntries(input)
}

function cleanSingleLine(text: string): string {
  return redactPaths(text.replace(/\r?\n+/g, ' ')).replace(/\s+/g, ' ').trim()
}

function upsertTopicSection(existing: string, headingTitle: string, date: string, key: string, text: string, rank: number): string {
  const cleanHeading = cleanSingleLine(headingTitle) || '未命名会话'
  const heading = `## ${cleanHeading}`
  const bullet = `- ${date} ${text}`
  const decorated = `${bullet} <!-- [${key}:p${rank}] -->`
  const keyPattern = new RegExp(`<!--\\s*\\[${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?::p(\\d+))?\\]\\s*-->$`)
  const raw = existing.replace(/\r\n?/g, '\n').trim()
  if (!raw) return `${heading}\n${decorated}\n`

  const sections: { header: string; lines: string[] }[] = []
  let current: { header: string; lines: string[] } | undefined
  for (const line of raw.split('\n')) {
    if (/^##\s+/.test(line.trim())) {
      current = { header: line.trim(), lines: [] }
      sections.push(current)
    } else if (current) {
      current.lines.push(line)
    } else if (line.trim()) {
      current = { header: '', lines: [line] }
      sections.push(current)
    }
  }

  let target = sections.find(section => section.header === heading)
  if (!target) {
    target = { header: heading, lines: [] }
    sections.push(target)
  }

  // Preserve higher-priority human revisions against late observations.
  for (const line of target.lines) {
    const matched = keyPattern.exec(line.trim())
    if (matched) {
      const existingRank = Number(matched[1] ?? 1)
      if (rank < existingRank) return existing.endsWith('\n') ? existing : existing + '\n'
    }
  }

  const normalizedLines = target.lines
    .map(line => line.trimEnd())
    .filter(line => {
      const trimmed = line.trim()
      if (!trimmed) return false
      if (keyPattern.test(trimmed)) return false
      const stripped = trimmed.replace(/^[-*]\s+\d{4}-\d{2}-\d{2}\s+/, '').replace(/\s*<!--\s*\[[^\]]+\]\s*-->$/, '').trim()
      return stripped !== text
    })
  normalizedLines.unshift(decorated)
  target.lines = normalizedLines

  return sections
    .map(section => section.header ? `${section.header}\n${section.lines.join('\n')}` : section.lines.join('\n'))
    .join('\n\n')
    .trimEnd() + '\n'
}

/**
 * Merge extracted background entries into the single-track Orca draft (`MEMORY.md`, `memory/people.md`, `memory/journal.md`).
 * Never touches `draft.soul`.
 */
export function mergeExtractionIntoDraft(
  draft: AccountDraft,
  entries: readonly ExtractedEntry[],
  peerName: string,
  sourceAt: number,
  kind: MemoryInput['kind'] = 'observation',
): void {
  const rank = jobPriority[kind]
  const date = todayIso(Number.isFinite(sourceAt) && sourceAt > 0 ? sourceAt : Date.now())
  const memoryLines = parseMemoryMd(draft.memoryMd)
  let memoryChanged = false

  for (const entry of entries) {
    const clean = cleanSingleLine(entry.text)
    if (!clean) continue
    if (entry.file === 'memory') {
      const idx = memoryLines.findIndex(item => item.text.trim() === clean)
      if (idx >= 0) memoryLines.splice(idx, 1)
      memoryLines.unshift({ id: '', date, text: clean, source: 'correction' })
      memoryChanged = true
    } else if (entry.file === 'people') {
      draft.topics['people.md'] = upsertTopicSection(draft.topics['people.md'] ?? '', peerName, date, entry.key, clean, rank)
    } else {
      draft.topics['journal.md'] = upsertTopicSection(draft.topics['journal.md'] ?? '', peerName, date, entry.key, clean, rank)
    }
  }

  if (memoryChanged) {
    draft.memoryMd = formatMemoryMd(memoryLines)
  }
}
