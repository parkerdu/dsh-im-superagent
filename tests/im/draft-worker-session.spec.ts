import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { draftSessionId, formatDraftSessionTitle } from '../../src/executor/turn.ts'
import type { DraftRunRequest } from '../../src/brain/draft-runner-port.ts'
import { isPublicWebUrl } from '../../src/app/worker-tools.ts'
import { WORKER_PRESET } from '../../src/app/sessions.ts'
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
const forecast = 'https://weather.example.org/forecast?days=7'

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
      expect(statSync(join(workspace, sid)).mode & 0o777).toBe(0o700)
      expect(workspaces).toHaveBeenCalledWith(workspace, '钉钉工作台')
      expect(host.controller.create).toHaveBeenCalledWith({ sessionId: sid, workspaceId: workspace, agentPreset: WORKER_PRESET })
      expect(host.controller.rename).toHaveBeenCalledWith({ sessionId: sid, title: expect.stringMatching(/^私聊 · Alice · \d{2}:\d{2}$/) })
      expect(permission).toHaveBeenCalledWith(expect.anything(), 'workspace-write')
      expect([...host.tools.get(sid)!.keys()]).toEqual(['im_memory'])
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

  it('shares worker tools and limits, denies IM and host access, then revokes all tools on abort', async () => {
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
      expect(tools.restrict).toHaveBeenCalledWith({ allow: expect.arrayContaining(['skill', 'web_search', 'web_fetch', 'bash', 'read', 'write', 'edit', 'glob', 'grep', 'job_list', 'todo_write']) })
      const guard = vi.mocked(tools.guard).mock.calls[0]![0]
      const check = (name: string, args = {}) => guard({ name, arguments: args } as never)
      for (const name of ['bash', 'pwsh', 'read', 'write', 'edit', 'glob', 'grep', 'job_output', 'todo_write', 'subagent', 'send_message', 'skill', 'web_search']) {
        expect(check(name, { command: 'echo ok', path: 'notes.txt' })).toBeUndefined()
      }
      for (const name of ['dws_send', 'orchestrator_report', 'feishu_send']) expect(check(name)).toBeTypeOf('string')
      for (const command of ['dws +messages-send', 'curl http://localhost/send', 'curl https://api.dingtalk.com/send',
        'cat .credentials.yaml', 'rm im-archive.sqlite', 'echo bad > SOUL.md', 'cat approval-secret']) expect(check('bash', { command })).toBeTypeOf('string')
      expect(check('write', { path: 'MEMORY.md' })).toBeTypeOf('string')
      expect(check('read', { file_path: join(host.directory, 'secrets.txt') })).toBeTypeOf('string')
      const root = realpathSync(join(host.directory, 'im-workspaces', 'dingtalk', agent.id))
      expect(check('write', { file_path: join(root, 'work.txt') })).toBeUndefined()
      expect(check('read', { file_path: root + '/../secrets.txt' })).toBeTypeOf('string')
      expect(check('bash', { command: 'curl https://docs.github.com/en' })).toBeUndefined()
      expect(check('bash', { command: 'echo ok', sandbox_permissions: 'danger-full-access' })).toBeTypeOf('string')
      expect(check('web_fetch', { url: forecast })).toBeUndefined()
      expect(check('web_fetch', { url: 'https://open.feishu.cn/send' })).toBeTypeOf('string')
      expect(check('im_memory', { action: 'remember', fact: '项目固定周五发布' })).toBeUndefined()
      await host.runTool(agent.id, 'im_memory', { action: 'upsert_topic', topic: 'projects', heading: '评审组', text: '项目固定周五发布' })
      const read = await host.runTool(runtime.masterId, 'im_memory', { action: 'read_topic', topic: 'projects' })
      expect(read.content).toContain('项目固定周五发布')
      expect(await host.runTool(agent.id, 'im_memory', { action: 'read_topic', topic: '../SOUL.md' })).toEqual({ error: 'memory_action_failed' })
      const next = runtime.executor.runDraft({ ...req, draftId: 'other' }, new AbortController().signal)
      await new Promise(resolve => setImmediate(resolve))
      expect(host.deliveries).toHaveBeenCalledTimes(1)
      expect(host.deliveries.mock.calls[0]![0].text).not.toContain('Private')
      controller.abort()
      await expect(first).rejects.toMatchObject({ name: 'AbortError' })
      expect(check('im_memory', { action: 'forget', fact: '项目' })).toBeTypeOf('string')
      await waitUntil(() => host.deliveries.mock.calls.length === 2)
      expect(agent.cancel).toHaveBeenCalled()
      expect(check('web_search')).toBeTypeOf('string')
      hold.resolve('review')
      expect(await next).toMatchObject({ raw: { text: 'review' } })
    } finally { hold.resolve('end'); await host.stop() }
  })

  it('allows public HTTPS articles, docs and arbitrary forecasts but blocks private and IM targets', () => {
    for (const url of ['https://zhuanlan.zhihu.com/p/123', 'https://docs.github.com/en?ref=web#next',
      forecast, 'https://fc2.com/', 'https://fd.example.org/', 'https://[2606:4700:4700::1111]/',
      'https://172.32.1.1/', 'https://notdingtalk.com/']) expect(isPublicWebUrl(url), url).toBe(true)
    for (const host of ['localhost.', 'x.localhost', 'printer.local.', 'metadata.google.internal', '0.0.0.0',
      '127.1', '2130706433', '10.1.2.3', '172.16.1.1', '172.31.1.1', '192.168.1.1', '169.254.169.254',
      '[::1]', '[::]', '[fc00::1]', '[fd12::1]', '[fe80::1]', '[febf::1]', '[::ffff:8.8.8.8]',
      'DingTalk.com.', 'api.dingtalk.com', 'open.feishu.cn', 'open.larksuite.com', 'a.larkoffice.com', 'qyapi.weixin.qq.com']) {
      expect(isPublicWebUrl('https://' + host + '/path'), host).toBe(false)
    }
    const authenticated = new URL('https://example.org')
    authenticated.username = 'test'
    authenticated.password = 'test'
    for (const url of [undefined, '', 'file:///etc/hosts', 'http://example.org', authenticated.href]) {
      expect(isPublicWebUrl(url)).toBe(false)
    }
  })

  it.each(['gateway/internal', 'unknown preset', 'agent-preset/not-found', 'mismatched header'])('rebinds a legacy draft before delivery and reuses its replacement (%s)', async reason => {
    const host = await startRuntime()
    const req = { ...request(), draftId: 'legacy1234567890', onSessionBound: vi.fn() }
    const legacy = draftSessionId(req.draftId)
    host.hooks.inherited = ['skill']
    try {
      if (reason === 'mismatched header') await host.controller.create({ sessionId: legacy, agentPreset: 'dsh-superagent-drafter' })
      else {
        const error = reason === 'unknown preset'
          ? { code: 'gateway/internal', message: 'resume failed for session "' + legacy + '": RemoteError: Unknown agent preset: dsh-superagent-drafter' }
          : { code: reason, message: 'resume failed for session "' + legacy + '": Error: agent preset "dsh-superagent-drafter" not found' }
        host.controller.resolveAgent.mockResolvedValueOnce({ error })
      }
      const first = await host.runtime.executor.runDraft(req, new AbortController().signal)
      const sid = first.workerSessionId
      expect(sid).not.toBe(legacy)
      expect(host.controller.create).toHaveBeenCalledWith(expect.objectContaining({ sessionId: sid, agentPreset: WORKER_PRESET }))
      expect(req.onSessionBound).toHaveBeenCalledWith(sid)
      expect(req.onSessionBound.mock.invocationCallOrder[0]).toBeLessThan(host.deliveries.mock.invocationCallOrder[0]!)
      expect(host.ctx.agents.get(sid as typeof legacy)!.ctx.tools.restrict).toHaveBeenCalledWith({ allow: ['skill'] })
      host.controller.resolveAgent.mockClear()
      const next = await host.runtime.executor.runDraft({ ...req, revision: 2, workerSessionId: sid }, new AbortController().signal)
      expect(next.workerSessionId).toBe(sid)
      expect(host.controller.resolveAgent).not.toHaveBeenCalledWith(legacy)
      expect(host.controller.create.mock.calls.filter(([call]) => call.sessionId === sid)).toHaveLength(1)
    } finally { await host.stop() }
  })

  it('preserves unrelated resume failures without redirecting the turn', async () => {
    const host = await startRuntime()
    const error = { code: 'gateway/internal', message: 'storage unavailable' }
    try {
      host.controller.resolveAgent.mockResolvedValueOnce({ error })
      await expect(host.runtime.executor.runDraft(request(), new AbortController().signal)).rejects.toBe(error)
      expect(host.deliveries).not.toHaveBeenCalled()
    } finally { await host.stop() }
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
