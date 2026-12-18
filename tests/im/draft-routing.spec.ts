import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { SettingsSchema, type RoleModel } from '../../src/policy.ts'
import { draftModel, parseModelJson } from '../../src/app/draft-model.ts'
import { initializeRoleModel } from '../../src/app/role-models.ts'
import { createBrain } from '../../src/brain/orchestrator.ts'
import { DingTalk } from '../../src/dingtalk/service.ts'
import { Store } from '../../src/app/store.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { account, approvalDigest, dm, event, MockDws } from '../fixtures/dingtalk.ts'

const defaultSettings = () => SettingsSchema.parse({})

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

type StreamChunk =
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'finish'; reason: { kind: 'stop' | 'length' } }

function textStream(chunks: string[], finishKind: 'stop' | 'length' = 'stop'): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const text of chunks) yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: finishKind } }
    },
  }
}

function createHostContext(options: {
  catalog: () => Promise<unknown>
  stream: (req: { provider: string; model: string; reasoningEffort?: string; system?: string }) => AsyncIterable<StreamChunk>
  resolveCallConfig?: (cfg: { provider: string; model: string; reasoningEffort?: string }) => Promise<unknown>
}) {
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  ctx.reflect.provide('modelController', { catalog: vi.fn(options.catalog) })
  ctx.reflect.provide('llm', {
    stream: vi.fn(options.stream),
    resolveCallConfig: vi.fn(options.resolveCallConfig ?? (async cfg => cfg)),
  })
  return ctx
}

async function startDingTalk(generate: ReturnType<typeof draftModel>, reports: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-draft-routing-'))
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const dws = new MockDws()
  const now = () => Date.now()
  const service = new DingTalk(store.db, work => store.atomic(work), dws, generate, join(dir, 'memory'),
    now, 20, err => reports.push(err), undefined, true, approvalDigest, 50, true)
  cleanup.push(async () => {
    await service.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  service.start()
  await vi.waitFor(() => {
    if (service.status().connectionState !== 'connected' || service.status().historyIncomplete) {
      throw new Error('waiting for mock stream')
    }
  }, { interval: 5 })
  const ingest = (id: string, text = `Message ${id}`) => {
    dws.listeners.get('all-direct')?.receive(event(id, { at: now(), text }))
  }
  const latestDraft = () => service.messages(dm.id, account.profile).drafts.at(-1)!
  return { service, ingest, latestDraft }
}

it('routes to deepseek-account when catalog.default is unroutable deepseek-official and supports model fallback', async () => {
  const calls: { provider: string; model: string }[] = []
  let defaultModel = 'deepseek-flash'
  let evalModel: RoleModel | null = null
  const resolveCallConfig = vi.fn(async (cfg: { provider: string; model: string }) => {
    if (cfg.provider === 'deepseek-official') {
      const err = new Error('provider disabled') as Error & { code: string }
      err.code = 'NO_ADAPTER'
      throw err
    }
    return cfg
  })
  const ctx = createHostContext({
    catalog: async () => ({
      default: { provider: 'deepseek-official', model: defaultModel },
      routableProviders: ['deepseek-account'],
      groups: [{
        id: 'deepseek-account',
        name: 'DeepSeek Account',
        models: [
          { id: 'deepseek-flash', name: 'DeepSeek Flash' },
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
        ],
      }],
      failures: [],
    }),
    resolveCallConfig,
    stream: req => {
      calls.push({ provider: req.provider, model: req.model })
      if (req.provider === 'deepseek-official') {
        const err = new Error('missing api key') as Error & { code: string }
        err.code = 'MISSING_CREDENTIAL'
        throw err
      }
      return textStream([req.system?.startsWith('Draft') ? '{"text":"收到，明天下午三点准时参会。"}' : '{"entries":[]}'])
    },
  })
  const settings = () => ({ ...defaultSettings(), eval: { ...defaultSettings().eval, model: evalModel } })
  const reports: unknown[] = []
  const { service, ingest, latestDraft } = await startDingTalk(draftModel(ctx, settings), reports)

  // 1) Default deepseek-official/deepseek-flash remaps to deepseek-account/deepseek-flash
  ingest('m1', '明天下午三点开会请确认')
  await service.idle()
  expect(latestDraft()).toMatchObject({ state: 'pending_review', text: '收到，明天下午三点准时参会。' })
  expect(calls.some(c => c.provider === 'deepseek-account' && c.model === 'deepseek-flash')).toBe(true)
  expect(calls.every(c => c.provider !== 'deepseek-official')).toBe(true)
  expect(reports).toEqual([])

  // 2) Unknown default model name falls back to first routable group model (deepseek-flash)
  calls.length = 0
  defaultModel = 'deepseek-nonexistent'
  const fallbackResult = await draftModel(ctx, settings)('draft', { ping: 1 }, new AbortController().signal)
  expect(fallbackResult).toEqual({ text: '收到，明天下午三点准时参会。' })
  expect(calls).toEqual([{ provider: 'deepseek-account', model: 'deepseek-flash' }])

  // 3) Explicitly configured unroutable provider matches model id in routable group even when resolveCallConfig fails
  calls.length = 0
  evalModel = { provider: 'deepseek-official', model: 'deepseek-chat' }
  await draftModel(ctx, settings)('draft', { ping: 2 }, new AbortController().signal)
  expect(calls).toEqual([{ provider: 'deepseek-account', model: 'deepseek-chat' }])
})

it('shows clear sign-in guidance when routableProviders is empty and recovers cleanly on regenerate', async () => {
  let signedIn = false
  const stream = vi.fn((req: { system?: string }) => textStream([req.system?.startsWith('Draft') ? '{"text":"已收到日程，准时参加。"}' : '{"entries":[]}']))
  const ctx = createHostContext({
    catalog: async () => signedIn
      ? {
          default: { provider: 'deepseek-official', model: 'deepseek-flash' },
          routableProviders: ['deepseek-account'],
          groups: [{ id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] }],
          failures: [],
        }
      : {
          default: { provider: 'deepseek-official', model: 'deepseek-flash' },
          routableProviders: [],
          groups: [],
          failures: [],
        },
    stream,
  })
  const reports: unknown[] = []
  const { service, ingest, latestDraft } = await startDingTalk(draftModel(ctx, defaultSettings), reports)

  ingest('m-unlogged', '请确认一下会议')
  await service.idle()
  const failed = latestDraft()
  expect(failed.state).toBe('generation_failed')
  expect(failed.text).toBe('尚未登录可用模型账号或配置 API Key，请先在左下角登录 DeepSeek 账号')
  expect(failed.text).not.toContain('Draft unavailable')
  expect(stream).not.toHaveBeenCalled()
  expect(reports.map(String).some(line => line.includes('category=no_routable_model') && line.includes('code=NO_ROUTABLE_MODEL'))).toBe(true)

  // User signs in and clicks "根据最新消息重拟" (regenerate)
  signedIn = true
  const regenerating = service.regenerate(failed.id, account.profile, failed.revision)
  expect(regenerating.state).toBe('generating')
  expect(regenerating.revision).toBe(failed.revision + 1)
  expect(regenerating.text).toBe('')

  await service.idle()
  const recovered = latestDraft()
  expect(recovered.state).toBe('pending_review')
  expect(recovered.revision).toBe(failed.revision + 1)
  expect(recovered.text).toBe('已收到日程，准时参加。')
  expect(stream).toHaveBeenCalled()
})

it('parses fenced or prose-wrapped JSON with harmless extra fields while rejecting empty text and malformed read_skill', async () => {
  expect(parseModelJson('好的，回复如下：\n```json\n{"text":"收到，马上看","extra":1}\n```\n供参考')).toEqual({
    text: '收到，马上看',
    extra: 1,
  })
  expect(parseModelJson('说明 {占位符} 草稿：{"text":"确认 {时间} 和 \\"会议室\\"","confidence":0.9} 结束')).toEqual({
    text: '确认 {时间} 和 "会议室"',
    confidence: 0.9,
  })

  const outputs = [
    '下面是拟稿结果：\n```json\n{"text":"收到，明天下午见！","confidence":0.98,"note":"harmless"}\n```',
    '{"text":"   "}',
    '{"read_skill":"not-a-uuid"}',
    '{"read_skill":"11111111-1111-4111-8111-111111111111","extra":true}',
  ]
  let idx = 0
  const ctx = createHostContext({
    catalog: async () => ({
      default: { provider: 'deepseek-account', model: 'deepseek-flash' },
      routableProviders: ['deepseek-account'],
      groups: [{ id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] }],
      failures: [],
    }),
    stream: () => textStream([outputs[idx++]!]),
  })
  const reports: unknown[] = []
  const brain = createBrain(undefined, draftModel(ctx, defaultSettings), 'dingtalk', true, err => reports.push(err))
  const makeEvent = (id: string) => ({
    id,
    scope: { account: account.profile, conversation: dm.id, participants: ['Alice'] },
    conversationTitle: 'Alice',
    source: { id, at: Date.now(), sender: 'Alice', senderId: dm.peerId, text: '明天见吗？', own: false },
    context: [],
  })

  const ok = await brain.submitInbound(makeEvent('e1'), new AbortController().signal)
  expect(ok).toMatchObject({ kind: 'reply', text: '收到，明天下午见！' })

  const emptyText = await brain.submitInbound(makeEvent('e2'), new AbortController().signal)
  expect(emptyText).toEqual({ kind: 'failed', userMessage: '模型返回格式异常，请重试', retryable: true })

  const badSkill = await brain.submitInbound(makeEvent('e3'), new AbortController().signal)
  expect(badSkill).toEqual({ kind: 'failed', userMessage: '模型返回格式异常，请重试', retryable: true })

  const extraSkill = await brain.submitInbound(makeEvent('e4'), new AbortController().signal)
  expect(extraSkill).toEqual({ kind: 'failed', userMessage: '模型返回格式异常，请重试', retryable: true })
  expect(reports).toHaveLength(3)
})

it('reports sanitized failure summaries without leaking chat bodies, tokens, or local paths', async () => {
  const secretChat = '机密聊天正文-报价单底价998万'
  const secretToken = ['Bearer', ' ', 'synthetic', 'SecretVal'.repeat(3)].join('')
  const secretPath = '/Users/alice/private/chat-notes.md'
  const cases: { err: () => unknown; expectedMsg: string; expectedCategory: string }[] = [
    {
      err: () => Object.assign(new Error(`auth failed ${secretToken} ${secretPath} ${secretChat}`), { code: 'MISSING_CREDENTIAL' }),
      expectedMsg: '模型未登录或未配置可用凭据，请先在左下角登录 DeepSeek 账号或检查 API Key',
      expectedCategory: 'auth_credential',
    },
    {
      err: () => {
        const e = new Error(`request timed out ${secretToken} ${secretPath} ${secretChat}`)
        e.name = 'TimeoutError'
        return e
      },
      expectedMsg: '模型调用超时，请重试',
      expectedCategory: 'timeout',
    },
    {
      err: () => new SyntaxError(`Unexpected token in ${secretChat} at ${secretPath} (${secretToken})`),
      expectedMsg: '模型返回格式异常，请重试',
      expectedCategory: 'format_error',
    },
  ]

  for (const [i, item] of cases.entries()) {
    const reports: unknown[] = []
    const brain = createBrain(undefined, async () => { throw item.err() }, 'dingtalk', true, err => reports.push(err))
    const res = await brain.submitInbound({
      id: `leak-${i}`,
      scope: { account: account.profile, conversation: dm.id, participants: ['Alice'] },
      source: { id: `m-${i}`, at: Date.now(), sender: 'Alice', senderId: dm.peerId, text: secretChat, own: false },
      context: [],
    }, new AbortController().signal)
    expect(res).toEqual({ kind: 'failed', userMessage: item.expectedMsg, retryable: true })
    expect(reports).toHaveLength(1)
    const logged = String(reports[0])
    expect(logged).toContain(`category=${item.expectedCategory}`)
    expect(logged).not.toContain(secretChat)
    expect(logged).not.toContain(secretToken)
    expect(logged).not.toContain(secretPath)
  }
})

it('remaps unroutable session default in initializeRoleModel when deepseek-account is routable', async () => {
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  ctx.reflect.provide('sessionProjections', {
    register: () => ({ stateOf: () => ({ sections: [], complete: false, needsRebuild: false }), dispose: () => {} }),
  })
  await ctx.plugin(SystemPrompt)
  ctx.reflect.provide('llm', { resolveCallConfig: vi.fn(async value => value) })
  ctx.reflect.provide('sessionPersistence', { flush: vi.fn(async () => {}) })
  ctx.reflect.provide('modelController', {
    catalog: vi.fn(async () => ({
      default: { provider: 'deepseek-official', model: 'deepseek-flash' },
      routableProviders: ['deepseek-account'],
      groups: [{ id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] }],
      failures: [],
    })),
  })
  const events: SessionEvent[] = []
  const session = {
    id: SessionId('routable-role'),
    snapshotEvents: () => [...events],
    requestHeader: () => undefined,
    append: (type: string, data: unknown) => {
      const ev = { type, data, seq: events.length, time: Date.now() } as unknown as SessionEvent
      events.push(ev)
      return ev
    },
  } as unknown as Session
  const agent = { ctx, session } as Agent

  await initializeRoleModel(ctx, agent, null)
  const selection = events.find(ev => ev.type === 'model/selection') as { data: ModelSelection } | undefined
  expect(selection?.data).toEqual({ provider: 'deepseek-account', model: 'deepseek-flash' })
})
