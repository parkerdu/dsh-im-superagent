import { statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { draftSessionId, formatDraftSessionTitle } from '../../src/executor/turn.ts'
import type { DraftRunRequest } from '../../src/brain/draft-runner-port.ts'
import { forecastUrl, WORKER_PRESET } from '../../src/app/sessions.ts'
import { ModelRouteError, resolveDraftModelRoute, selectRoutableModel } from '../../src/app/draft-model-route.ts'
import { DingTalk } from '../../src/dingtalk/service.ts'
import { openArchive } from '../../src/im-core/archive-store.ts'
import { account, dm, historical, MockDws } from '../fixtures/dingtalk.ts'
import { startRuntime } from '../fixtures/host.ts'
import { deferred, waitUntil } from '../fixtures/async.ts'

const request = (): DraftRunRequest => ({
  draftId: '00000000-1111-2222-3333-000000000000', revision: 1, channel: 'dingtalk',
  conversationKind: 'group', conversationTitle: '评审组', at: Date.now(), promptInput: { source: 'Synthetic request' },
  memory: '<memory>Private preference</memory>',
  skills: [{ id: 'demo', name: 'im-demo', description: 'Review meetings', load: () => 'Private instructions' }],
})
const forecast = 'https://api.open-meteo.com/v1/forecast?latitude=30.27&longitude=120.15&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1'

describe('IM dispatch through the Superagent executor', () => {
  it('formats session titles with 私聊 / 群聊 prefix, 16-char truncation, control-char stripping, and HH:mm', () => {
    const at = new Date(2026, 11, 19, 9, 5).getTime()
    expect(formatDraftSessionTitle('dm', '陈明', at)).toBe('私聊 · 陈明 · 09:05')
    expect(formatDraftSessionTitle('direct', '一二三四五六七八九十甲乙丙丁戊己庚辛', at)).toBe('私聊 · 一二三四五六七八九十甲乙丙丁戊己 · 09:05')
    expect(formatDraftSessionTitle('group', '产品\r\n评审\t群\x00通知', at)).toBe('群聊 · 产品评审群通知 · 09:05')
    expect(formatDraftSessionTitle('group', '   \n\t  ', at)).toBe('群聊 · 未命名会话 · 09:05')
  })

  it('binds a visible Session before delivery and reuses it on redraft through the ordinary launch queue', async () => {
    const host = await startRuntime()
    const { effects, executor } = host.runtime
    const memoryGenerate = vi.fn(async () => ({ entries: [] }))
    const archive = openArchive(host.directory)
    const dws = new MockDws()
    const service = new DingTalk(archive.db, archive.atomic, dws, memoryGenerate, join(host.directory, 'memory'),
      Date.now, 20, () => {}, account.profile, true, undefined, 50, true, undefined, executor)
    const launch = vi.spyOn(effects, 'enqueue')
    const workspaces = vi.spyOn(host.ctx.workspaceRegistry, 'create')
    const permission = vi.spyOn(host.ctx.permissionPresets, 'set')
    const first = deferred<string>()
    host.hooks.draft = first.promise
    try {
      service.start()
      await waitUntil(() => service.status().connectionState === 'connected')
      service.ingest(account, historical('msg-one', Date.now()))
      await waitUntil(() => host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('im-draft-')))
      const current = () => service.messages(dm.id, account.profile).drafts[0]!
      const draft = current(), sid = draftSessionId(draft.id)
      expect(draft).toMatchObject({ state: 'generating', revision: 1, workerSessionId: sid })
      expect(launch).toHaveBeenCalledWith('launch', expect.any(String), { draft: expect.any(String) })
      const workspace = join(host.directory, 'im-workspaces', 'dingtalk')
      expect(statSync(workspace).mode & 0o777).toBe(0o700)
      expect(workspaces).toHaveBeenCalledWith(workspace, '钉钉工作台')
      expect(host.controller.create).toHaveBeenCalledWith({ sessionId: sid, workspaceId: workspace, agentPreset: WORKER_PRESET })
      expect(host.controller.rename).toHaveBeenCalledWith({ sessionId: sid, title: expect.stringMatching(/^私聊 · Alice · \d{2}:\d{2}$/) })
      expect(permission).toHaveBeenCalledWith(expect.anything(), 'read-only')
      expect(host.tools.get(sid)?.size).toBe(0)
      first.resolve('第一版')
      await service.idle()
      expect(current()).toMatchObject({ state: 'pending_review', text: '第一版' })
      host.hooks.draft = Promise.resolve('第二版')
      const before = host.controller.create.mock.calls.length
      service.regenerate(draft.id, account.profile, draft.revision)
      await service.idle()
      expect(current()).toMatchObject({ workerSessionId: sid, text: '第二版' })
      expect(host.controller.create.mock.calls.length).toBe(before)
      expect(memoryGenerate).toHaveBeenCalled()
      expect(dws.send).not.toHaveBeenCalled()
    } finally {
      first.resolve('结束')
      await service.stop()
      archive.close()
      await host.stop()
    }
  })

  it('shares worker limits, denies shell, messaging, and unconfigured skills, then revokes all tools on abort', async () => {
    const host = await startRuntime()
    const { runtime } = host
    const controller = new AbortController()
    const hold = deferred<string>()
    host.hooks.draft = hold.promise
    try {
      const settings = runtime.store.settings()
      runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1 } })
      const req = request()
      const first = runtime.executor.runDraft(req, controller.signal)
      await waitUntil(() => host.deliveries.mock.calls.length > 0)
      const agent = host.ctx.agents.get(draftSessionId(req.draftId))!
      const tools = agent.ctx.tools
      expect(tools.restrict).toHaveBeenCalledWith({ allow: ['skill', 'web_search', 'web_fetch'] })
      const guard = vi.mocked(tools.guard).mock.calls[0]![0]
      const check = (name: string, args = {}) => guard({ name, arguments: args } as never)
      for (const name of ['bash', 'pwsh', 'write', 'edit', 'read', 'subagent', 'dws_send', 'send_message', 'orchestrator_report']) {
        expect(check(name)).toBeTypeOf('string')
      }
      expect(check('web_fetch', { url: forecast })).toBeUndefined()
      expect(check('web_search')).toBeUndefined()
      expect(check('skill', { name: 'im-demo' })).toBeUndefined()
      expect(check('skill', { name: 'unconfigured' })).toBeTypeOf('string')
      const next = runtime.executor.runDraft({ ...req, draftId: 'other' }, new AbortController().signal)
      await new Promise(resolve => setImmediate(resolve))
      expect(host.deliveries).toHaveBeenCalledTimes(1)
      expect(host.deliveries.mock.calls[0]![0].text).not.toContain('Private')
      controller.abort()
      await expect(first).rejects.toMatchObject({ name: 'AbortError' })
      await waitUntil(() => host.deliveries.mock.calls.length === 2)
      expect(agent.cancel).toHaveBeenCalled()
      expect(check('web_search')).toBeTypeOf('string')
      hold.resolve('review')
      expect(await next).toMatchObject({ raw: { text: 'review' } })
    } finally { hold.resolve('end'); await host.stop() }
  })

  it('limits anonymous fetch to public forecast parameters', () => {
    expect(forecastUrl(forecast)).toBe(true)
    for (const url of ['file:///etc/hosts', 'http://localhost/', forecast + '&extra=secret', forecast + '#secret',
      forecast.replace('30.27', '91'), forecast.replace('30.27', 'secret'), forecast.replace('https:', 'http:'),
      forecast.replace('.com/', '.com@localhost/'), forecast.replace('.com/', '.com.example/'), forecast.replace('/forecast', '/other')]) {
      expect(forecastUrl(url)).toBe(false)
    }
  })

  it('auto-routes to deepseek-account via routableProviders and throws ModelRouteError when no provider is routable', async () => {
    const selected = selectRoutableModel({
      default: { provider: 'deepseek-official', model: 'deepseek-chat' },
      routableProviders: ['other-provider', 'deepseek-account'],
      groups: [
        { id: 'other-provider', name: 'Other', models: [{ id: 'other-model', name: 'Other' }] },
        { id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-reasoner', name: 'Reasoner' }] },
      ],
      failures: [],
    })
    expect(selected).toEqual({ provider: 'deepseek-account', model: 'deepseek-reasoner' })

    const host = await startRuntime()
    try {
      host.modelController.catalog.mockResolvedValueOnce({ default: selected, routableProviders: [], groups: [], failures: [] })
      await expect(resolveDraftModelRoute(host.ctx, null)).rejects.toBeInstanceOf(ModelRouteError)
    } finally { await host.stop() }
  })
})
