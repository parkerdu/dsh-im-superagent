import { formatMemoryMd, parseMemoryMd, todayIso, type MemoryEntry } from './memory-ops.ts'
import type { SoulProposal, SoulStore } from './soul-store.ts'
import type { AccountMemoryStore } from './store.ts'
import { normalizeTopicFile } from './topic-store.ts'

export type CorrectionAction = 'once' | 'memory' | 'soul_proposal'

export interface CorrectionRequest {
  draftId: string
  feedback: string
  action?: CorrectionAction
  topic?: string
  topicDetail?: string
  baseRevision?: number
}

export interface CorrectionResult {
  action: CorrectionAction
  revision: number
  entry?: MemoryEntry
  soulProposal?: SoulProposal
}

const LOCAL_PATH_RE = /(?:file:\/\/|\b[A-Za-z]:[\\/]|~\/|\/(?:Users|home|private|tmp|var|opt|etc|root|Volumes|Applications|Library|mnt|usr|srv|data|workspace)\/)[^\r\n<>"'`，。；！？\]\)]*/gi

/**
 * Distill operator correction into a concise, high-signal single line.
 * Preserves full business entity, person, and project names; only strips control noise and local paths.
 */
export function distillMemoryLine(feedback: string): string {
  return feedback
    .replace(/\r?\n+/g, ' ')
    .replace(LOCAL_PATH_RE, '[path]')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Explicit three-way correction router: once (no write), memory (MEMORY.md + optional topic), or soul_proposal (diff). */
export class CorrectionRouter {
  constructor(
    private readonly store: AccountMemoryStore,
    private readonly soul: SoulStore,
    private readonly now = Date.now,
  ) {}

  async route(req: CorrectionRequest): Promise<CorrectionResult> {
    const action: CorrectionAction = req.action ?? 'once'
    const clean = distillMemoryLine(req.feedback)
    const current = this.store.readAccount()

    if (action === 'once') {
      return { action: 'once', revision: current.revision }
    }

    if (action === 'soul_proposal') {
      const soulProposal = this.soul.proposeDiff(clean, `来自拟稿矫正 (${req.draftId || 'manual'})`)
      return { action: 'soul_proposal', revision: current.revision, soulProposal }
    }

    const date = todayIso(this.now())
    const topic = req.topic?.trim() ? normalizeTopicFile(req.topic) : undefined
    const detail = req.topicDetail?.trim()
    let created!: MemoryEntry
    const { revision } = await this.store.commit('owner', req.baseRevision, '通过矫正记入长期记忆', draft => {
      const existing = parseMemoryMd(draft.memoryMd)
      const deduped = existing.filter(item => item.text.trim() !== clean)
      const next = [{ date, text: clean, ...(topic ? { topic } : {}), source: 'correction' as const }, ...deduped]
      draft.memoryMd = formatMemoryMd(next)
      created = parseMemoryMd(draft.memoryMd)[0]!
      created.source = 'correction'
      if (topic && detail) {
        const prev = (draft.topics[topic] ?? '').trimEnd()
        const line = detail.startsWith('-') || detail.startsWith('#') ? detail : `- ${date} ${detail}`
        draft.topics[topic] = prev ? `${prev}\n${line}\n` : `${line}\n`
      }
    })
    return { action: 'memory', revision, entry: created }
  }
}
