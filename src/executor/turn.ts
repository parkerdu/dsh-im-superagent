import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { DraftModelError, parseModelJson } from '../app/draft-model-route.ts'
import type { DraftRunRequest, DraftRunResult, DraftConversationKind } from '../brain/draft-runner-port.ts'
import type { ExecutorHost } from './assignments.ts'
import { stopBackground, until, untilQuiet } from './background.ts'

export const DRAFT_SESSION_PREFIX = 'im-draft-'

/** Deterministic 1-draft-1-session id (`im-draft-<16 chars>`). */
export function draftSessionId(draftId: string): SessionId {
  const safe = draftId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'draft'
  return `${DRAFT_SESSION_PREFIX}${safe}` as SessionId
}

/**
 * Format the DSH sidebar session title per Owner specification:
 * `私聊 · <会话名截断至16字> · <HH:mm>` or `群聊 · <会话名截断至16字> · <HH:mm>`.
 */
export function formatDraftSessionTitle(kind: DraftConversationKind, conversationTitle: string, at: number): string {
  const prefix = kind === 'group' ? '群聊' : '私聊'
  const cleaned = conversationTitle.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').replace(/\s+/g, ' ').trim()
  const name = [...(cleaned || '未命名会话')].slice(0, 16).join('')
  const date = new Date(Number.isFinite(at) ? at : Date.now())
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${prefix} · ${name} · ${hh}:${mm}`
}

export function lastAssistantText(agent: Agent, from = 0): string {
  const last = agent.session.snapshotEvents().slice(from).filter(event => event.type === 'assistant/message').at(-1)
  return last?.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() ?? ''
}

async function admitImages(agent: Agent, req: DraftRunRequest, signal: AbortSignal) {
  if (!req.images?.length) return
  try {
    const route = agent.model?.current?.()
    if (route) {
      const info = await agent.ctx.llm.resolveModelInfo(route.provider, route.model, signal)
      if (info.inputModalities && !info.inputModalities.includes('image')) throw new Error()
    }
    signal.throwIfAborted()
    const attachments = agent.ctx.get('attachments')
    if (!attachments || req.images.length > 3) throw new Error()
    return await attachments.saveImages(req.images.map(({ data, mediaType }) => ({ data, mediaType })))
  } catch {
    signal.throwIfAborted()
    throw Object.assign(new Error('Image admission failed'), { code: 'IMAGE_UNAVAILABLE' })
  }
}

/** Collect one structured answer from a native worker turn. No results or tool access survive cancellation. */
export async function draftTurn(host: ExecutorHost, req: DraftRunRequest, id: string, signal: AbortSignal): Promise<DraftRunResult> {
  signal.throwIfAborted()
  const base = draftSessionId(req.draftId)
  const bound = req.workerSessionId === base + '-worker' ? req.workerSessionId : base
  const workspace = join(host.machine.stateDir, 'im-workspaces', req.channel.replace(/[^a-zA-Z0-9_-]/g, '') || 'dingtalk')
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  const title = formatDraftSessionTitle(req.conversationKind, req.conversationTitle, req.at)
  const agent = await host.sessions.ensure(bound, workspace, title, 'worker')
  const sessionId = agent.id
  // Keep the workspace header for sidebar grouping, but give each agent its own writable root.
  const directory = join(await realpath(workspace), sessionId)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (await realpath(directory) !== directory) throw new Error('Unsafe worker directory')
  const cwd = host.context.get('workingDirectory') as { set(agent: Agent, path: string, signal: AbortSignal): Promise<string> }
  await cwd.set(agent, directory, signal)
  await host.context.sessionPersistence.flush()
  signal.throwIfAborted()
  req.onSessionBound?.(sessionId)
  await until(agent.whenIdle(), signal)
  signal.throwIfAborted()
  const clear = host.sessions.bindDraft(agent, req, directory)
  const from = agent.session.snapshotEvents().length
  let failure: unknown, requestError: unknown
  const off = host.context.on('agent/error', event => { if (event.agent === agent) failure = event.error })
  const offRequest = host.context.on('agent/request-error', (event, next) => {
    if (event.agent === agent) requestError = event.failure
    return next()
  })
  const cancel = () => agent.cancel({ kind: 'user' }, { keepInbox: false })
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const images = await admitImages(agent, req, signal)
    const text = JSON.stringify({ revision: req.revision, conversation: req.conversationTitle, ...req.promptInput,
      imageMessageIds: req.images?.map(image => image.messageId) })
    await host.sessions.prompt(sessionId, id, text, 'queue', () => {
      signal.throwIfAborted()
      if (host.paused() || host.closing()) throw new Error('Dispatch paused')
    }, undefined, images)
    do {
      await until(agent.whenIdle(), signal)
      signal.throwIfAborted()
    } while (!await untilQuiet(host.context, agent, signal))
    signal.throwIfAborted()
    if (failure) throw failure
    const output = lastAssistantText(agent, from)
    if (!output) throw requestError ?? new DraftModelError('INCOMPLETE_RESPONSE', 'Worker completed without an answer')
    const events = agent.session.snapshotEvents().slice(from)
    const loaded = new Set(events.flatMap(event => event.type === 'tool/result' && !event.data.message.isError
      ? [event.data.message.toolCallId] : []))
    const invokedSkills = new Set<string>()
    for (const event of events) {
      if (event.type !== 'tool/call' || event.data.name !== 'skill' || !loaded.has(event.data.callId)) continue
      const name = JSON.parse(event.data.arguments).name as string
      if (name) invokedSkills.add(req.skills.find(skill => skill.name === name)?.id ?? name)
    }
    return { raw: parseModelJson(output), workerSessionId: sessionId, invokedSkills: [...invokedSkills] }
  } finally {
    signal.removeEventListener('abort', cancel)
    off()
    offRequest()
    clear()
    if (signal.aborted || failure) await stopBackground(host.context, agent.id, 'Draft ended')
  }
}
