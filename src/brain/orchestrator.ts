import { z } from 'zod'
import type { DraftSessionRunner } from './draft-runner-port.ts'
import type { Generate } from './memory-port.ts'
import type { BrainPort, InboundMessageEvent, SourceResult } from './orchestrator-port.ts'
import { MemoryCenter } from './memory/center.ts'
import { redactPaths } from './memory/prompt-composer.ts'

const response = z.union([
  z.object({
    kind: z.literal('reply').optional(),
    text: z.string().refine(value => value.trim().length > 0, 'empty reply text'),
    citedUrls: z.array(z.string()).optional(),
  }),
  z.object({ kind: z.literal('no_reply'), reason: z.string() }),
  z.object({ kind: z.literal('ask_owner'), question: z.string(), missingClues: z.array(z.string()).default([]) }),
  z.object({ kind: z.literal('defer'), retryAfterMs: z.number().int().min(1000).max(86400000), reason: z.string() }),
  z.object({ kind: z.literal('failed'), retryable: z.boolean(), userMessage: z.string() }),
])
const request = z.object({ read_skill: z.string().uuid() }).strict()

const SAFE_CODE = /^[A-Z][A-Z0-9_]{1,48}$/
const SAFE_TYPE = /^[A-Za-z][A-Za-z0-9_]{0,40}$/
const AUTH_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID',
  'AUTH', 'NO_CREDENTIAL_STORE', 'HTTP_401', 'HTTP_403', 'AUTH_FAILED', 'AUTH_REQUIRED', 'INVALID_API_KEY', 'UNAUTHORIZED', 'FORBIDDEN'])
const FORMAT_CODES = new Set(['INVALID_JSON', 'MALFORMED_RESPONSE', 'INVALID_RESPONSE', 'EMPTY_RESPONSE', 'INCOMPLETE_RESPONSE'])
const QUOTA_CODES = new Set(['RATE_LIMIT', 'RATE_LIMITED', 'QUOTA', 'QUOTA_EXCEEDED', 'ACCOUNT_QUOTA', 'HTTP_429'])
const MODEL_CODES = new Set(['NO_ADAPTER', 'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED', 'INVALID_CONFIG', 'UNSUPPORTED_REASONING_EFFORT', 'MODEL_NOT_FOUND'])
const TRANSPORT_CODES = new Set(['TRANSPORT', 'SERVER', 'STREAM_CLOSED', 'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504', 'NETWORK_ERROR'])

function readCode(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  if ('code' in error && typeof (error as { code: unknown }).code === 'string') return (error as { code: string }).code
  if ('cause' in error) {
    const cause = (error as { cause: unknown }).cause
    if (cause && typeof cause === 'object' && 'code' in cause && typeof (cause as { code: unknown }).code === 'string') {
      return (cause as { code: string }).code
    }
  }
  return ''
}

function safeDiagnostic(category: string, error: unknown): Error {
  const rawCode = readCode(error)
  const rawType = error instanceof Error && error.name ? error.name : typeof error
  const code = SAFE_CODE.test(rawCode) ? rawCode : undefined
  const type = SAFE_TYPE.test(rawType) ? rawType : 'Error'
  return new Error(code
    ? `IM draft generation failed (category=${category}, code=${code}, type=${type})`
    : `IM draft generation failed (category=${category}, type=${type})`)
}

/** Classify drafting failures into sanitized Chinese user messages and safe diagnostic errors without leaking chat text. */
export function classifyDraftFailure(error: unknown): { userMessage: string; retryable: boolean; diagnostic: Error } {
  const code = readCode(error)
  const name = error instanceof Error ? error.name : ''
  const causeMessage = error instanceof Error && error.cause instanceof Error ? error.cause.message : ''
  const message = `${error instanceof Error ? error.message : ''} ${causeMessage}`
  const fail = (category: string, userMessage: string, retryable = true) => ({
    userMessage,
    retryable,
    diagnostic: safeDiagnostic(category, error),
  })
  if (code === 'NO_ROUTABLE_MODEL' || name === 'ModelRouteError') {
    return fail('no_routable_model', '尚未登录可用模型账号或配置 API Key，请先在左下角登录 DeepSeek 账号')
  }
  if (AUTH_CODES.has(code) || /missing.*credential|api.?key|unauthoriz|sign.?in|not logged in|invalid.?token|\bauth\b/i.test(message)) {
    return fail('auth_credential', '模型未登录或未配置可用凭据，请先在左下角登录 DeepSeek 账号或检查 API Key')
  }
  if (code === 'TIMEOUT' || code === 'ABORTED' || name === 'TimeoutError' || name === 'AbortError' || /timed?\s*out|timeout|ETIMEDOUT/i.test(message)) {
    return fail('timeout', '模型调用超时，请重试')
  }
  if (QUOTA_CODES.has(code) || /rate.?limit|quota|too many requests|\b429\b/i.test(message)) {
    return fail('quota_or_rate_limit', '模型额度不足或触发限流，请稍后重试')
  }
  if (code === 'CONTEXT_WINDOW_EXCEEDED' || code === 'RESPONSE_TOO_LARGE') {
    return fail('context_limit', '对话内容超出模型长度限制，请重试')
  }
  if (error instanceof z.ZodError || error instanceof SyntaxError || FORMAT_CODES.has(code)) {
    return fail('format_error', '模型返回格式异常，请重试')
  }
  if (MODEL_CODES.has(code)) {
    return fail('model_unavailable', '当前模型配置不可用，请检查模型设置后重试')
  }
  if (code === 'CONTENT_REFUSED') {
    return fail('content_refused', '模型拒绝生成该条草稿，请人工回复', false)
  }
  if (TRANSPORT_CODES.has(code) || /^HTTP_5\d\d$/.test(code) || /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|network|socket/i.test(message)) {
    return fail('transport_or_server', '模型服务连接异常，请稍后重试')
  }
  return fail('unknown', '拟稿调用失败，请稍后重试')
}

export function createBrain(
  path: string | undefined,
  generate: Generate,
  channel: string,
  enabled: boolean,
  report: (error: unknown) => void = () => {},
  runner?: DraftSessionRunner,
): BrainPort & { memory: MemoryCenter } {
  const memory = new MemoryCenter(path, generate, channel)
  const recent = new Map<string, InboundMessageEvent>()
  let activeWorkers = 0

  function toReplyResult(
    parsed: z.infer<typeof response>,
    snapshot: ReturnType<MemoryCenter['snapshot']>,
    injection: ReturnType<MemoryCenter['composePrompt']>,
    invokedSkills: string[],
    workerSessionId?: string,
  ): SourceResult {
    const withSession = workerSessionId ? { workerSessionId } : {}
    if (!('text' in parsed)) return { ...parsed, ...withSession }
    const sources = [...new Set([
      ...injection.sources,
      snapshot.memoryMd ? 'memory.md' : '',
      snapshot.peopleMd ? 'people.md' : '',
      ...snapshot.notes.map(note => note.path),
    ].filter(Boolean))]
    return {
      kind: 'reply',
      text: redactPaths(parsed.text),
      citedUrls: parsed.citedUrls ?? [],
      memoryVersion: snapshot.version + injection.revision,
      sources,
      sourceIds: snapshot.sourceIds,
      invokedSkills,
      ...withSession,
    }
  }

  async function submitInbound(event: InboundMessageEvent, signal: AbortSignal): Promise<SourceResult> {
    if (!enabled) return { kind: 'failed', userMessage: '未启用自动拟稿', retryable: false }
    if (signal.aborted) return { kind: 'failed', userMessage: '拟稿已取消', retryable: true }
    if (!event.source) return { kind: 'failed', userMessage: '缺少原始消息上下文，无法拟稿', retryable: false }
    activeWorkers++
    let boundSessionId: string | undefined
    try {
      recent.delete(event.id)
      if (recent.size >= 256) recent.delete(recent.keys().next().value!)
      recent.set(event.id, event)
      const snapshot = memory.snapshot(event.scope, 9000)
      const recentText = [event.source.sender, event.source.text, ...event.context.slice(-6).map(item => item.text)].filter(Boolean).join('\n')
      const injection = memory.composePrompt({ conversationTitle: event.conversationTitle, recentText })
      const { source, context, correctionFeedback, originalDraft } = event
      const input = { source, context, memory: snapshot, injection: injection.xml, correctionFeedback, originalDraft }

      if (runner) {
        const readMemory = (part: 'soul' | 'memory' | 'topic', topic?: string): string => {
          if (part === 'soul') return redactPaths(memory.readSoul().raw)
          if (part === 'memory') {
            const entries = memory.listEntries().map(item => `- ${item.date} ${item.text}`).join('\n')
            return redactPaths(entries || snapshot.memoryMd || '(空)')
          }
          if (!topic) return memory.listTopics().map(item => item.name).join(', ') || '(暂无主题笔记)'
          try {
            return redactPaths(memory.readTopic(topic).content)
          } catch {
            const names = memory.listTopics().map(item => item.name).join(', ')
            return `未找到主题 ${topic}。可用主题：${names || '无'}`
          }
        }
        const readSkill = (skillId: string): string => {
          const parsedId = z.string().uuid().parse(skillId)
          if (!injection.availableSkills.includes('id="' + parsedId + '"')) {
            throw new Error('Skill is not enabled or unavailable for this draft')
          }
          return redactPaths(memory.skills.readSkill(parsedId))
        }
        const run = await runner.runDraft({
          draftId: event.id,
          revision: event.revision ?? 1,
          channel,
          conversationTitle: event.conversationTitle ?? '',
          conversationKind: event.kind ?? 'dm',
          at: event.at ?? Date.now(),
          promptInput: input,
          availableSkills: injection.availableSkills,
          readMemory,
          readSkill,
          onSessionBound: sessionId => {
            boundSessionId = sessionId
            event.onSessionBound?.(sessionId)
          },
        }, signal)
        const parsed = response.parse(run.raw)
        return toReplyResult(parsed, snapshot, injection, run.invokedSkills, run.workerSessionId)
      }

      const loaded: Record<string, string> = {}
      for (let i = 0; i <= 2; i++) {
        signal.throwIfAborted()
        const value = await generate('draft', i ? { ...input, requestedSkills: { ...loaded } } : input, signal)
        const read = request.safeParse(value)
        if (read.success) {
          const id = read.data.read_skill
          if (i === 2 || loaded[id] !== undefined || !injection.availableSkills.includes('id="' + id + '"')) {
            report(new Error('IM draft generation failed (category=skill_loop, type=Error)'))
            return { kind: 'failed', userMessage: '模型调用技能异常，请重试', retryable: true }
          }
          loaded[id] = memory.skills.readSkill(id)
          continue
        }
        const parsed = response.parse(value)
        return toReplyResult(parsed, snapshot, injection, Object.keys(loaded))
      }
      report(new Error('IM draft generation failed (category=skill_loop, type=Error)'))
      return { kind: 'failed', userMessage: '模型调用技能异常，请重试', retryable: true }
    } catch (error) {
      const withSession = boundSessionId ? { workerSessionId: boundSessionId } : {}
      if (signal.aborted) return { kind: 'failed', userMessage: '拟稿已取消', retryable: true, ...withSession }
      const failure = classifyDraftFailure(error)
      report(failure.diagnostic)
      return { kind: 'failed', userMessage: failure.userMessage, retryable: failure.retryable, ...withSession }
    } finally {
      activeWorkers--
    }
  }

  async function redraftWithClue(id: string, clue: string, signal: AbortSignal) {
    const event = recent.get(id)
    return event ? submitInbound({ ...event, correctionFeedback: clue }, signal)
      : { kind: 'failed' as const, userMessage: '未找到原拟稿上下文，请重试', retryable: true }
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
