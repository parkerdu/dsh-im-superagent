import { z } from 'zod'
import type { Generate } from './memory-port.ts'
import type { BrainPort, InboundMessageEvent, SourceResult } from './orchestrator-port.ts'
import { MemoryCenter } from './memory/center.ts'
import { redactPaths } from './memory/prompt-composer.ts'

const response = z.union([
  z.object({ kind: z.literal('reply').optional(), text: z.string(), citedUrls: z.array(z.string()).optional() }).strict(),
  z.object({ kind: z.literal('no_reply'), reason: z.string() }),
  z.object({ kind: z.literal('ask_owner'), question: z.string(), missingClues: z.array(z.string()) }),
  z.object({ kind: z.literal('defer'), retryAfterMs: z.number().int().min(1000).max(86400000), reason: z.string() }),
  z.object({ kind: z.literal('failed'), retryable: z.boolean(), userMessage: z.string() }),
])
const request = z.object({ read_skill: z.string().uuid() }).strict()
const unavailable: SourceResult = { kind: 'failed', userMessage: 'Draft unavailable', retryable: true }
export function createBrain(path: string | undefined, generate: Generate, channel: string, enabled: boolean): BrainPort & { memory: MemoryCenter } {
  const memory = new MemoryCenter(path, generate, channel)
  const recent = new Map<string, InboundMessageEvent>()
  let activeWorkers = 0
  async function submitInbound(event: InboundMessageEvent, signal: AbortSignal): Promise<SourceResult> {
    if (!enabled || signal.aborted || !event.source) return unavailable
    activeWorkers++
    try {
      recent.delete(event.id)
      if (recent.size >= 256) recent.delete(recent.keys().next().value!)
      recent.set(event.id, event)
      const snapshot = memory.snapshot(event.scope, 9000)
      const recentText = [event.source.sender, event.source.text, ...event.context.slice(-6).map(item => item.text)].filter(Boolean).join('\n')
      const injection = memory.composePrompt({ conversationTitle: event.conversationTitle, recentText })
      const { source, context, correctionFeedback, originalDraft } = event
      const input = { source, context, memory: snapshot, injection: injection.xml, correctionFeedback, originalDraft }
      const loaded: Record<string, string> = {}
      for (let i = 0; i <= 2; i++) {
        signal.throwIfAborted()
        const value = await generate('draft', i ? { ...input, requestedSkills: { ...loaded } } : input, signal)
        const read = request.safeParse(value)
        if (read.success) {
          const id = read.data.read_skill
          if (i === 2 || loaded[id] !== undefined || !injection.availableSkills.includes('id="' + id + '"')) return unavailable
          loaded[id] = memory.skills.readSkill(id)
          continue
        }
        const result = response.parse(value)
        if (!('text' in result)) return result
        const sources = [...new Set([
          ...injection.sources,
          snapshot.memoryMd ? 'memory.md' : '',
          snapshot.peopleMd ? 'people.md' : '',
          ...snapshot.notes.map(note => note.path),
        ].filter(Boolean))]
        return { kind: 'reply', text: redactPaths(result.text), citedUrls: result.citedUrls ?? [],
          memoryVersion: snapshot.version + injection.revision, sources, sourceIds: snapshot.sourceIds, invokedSkills: Object.keys(loaded) }
      }
      return unavailable
    } catch { return unavailable } finally { activeWorkers-- }
  }
  async function redraftWithClue(id: string, clue: string, signal: AbortSignal) {
    const event = recent.get(id)
    return event ? submitInbound({ ...event, correctionFeedback: clue }, signal) : unavailable
  }
  return {
    memory, submitInbound, redraftWithClue, health: () => ({ ready: enabled, activeWorkers }),
    async redraftWithCorrection(req, signal) {
      signal.throwIfAborted()
      const routing = await memory.submitCorrection(req)
      return { routing, result: await redraftWithClue(req.draftId, req.feedback, signal) }
    },
  }
}
