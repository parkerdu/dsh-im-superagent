/**
 * 已验收需求（#18–#34）→ 0-Token 测试文件映射索引表
 * 默认指 tests/im/ 下的 *.spec.ts，TSX 标明后缀。跨模块场景在本文件按 Item 编号检索。
 *
 * 需求             | 主要行为                       | 专项测试
 * #18–#21          | Harness、裁判、工作树与 58199   | tests/contracts/、worktree、tests/dingtalk.spec.ts、tests/panel-dingtalk.spec.tsx、scripts/{guard,e2e}.mjs
 * #24              | 头像、富卡片、精简设置与审核    | avatar-media、media-render.spec.tsx、tests/ding-avatar.spec.tsx
 * #25、#28         | rc.4 与 DeepSeek 账号路由      | draft-routing、tests/dsh-im-superagent-model.spec.ts
 * #26              | Markdown、学习、工具与每日整理  | markdown-memory、memory、memory-schedule、backend、draft-worker-session
 * #27、#33         | 入门用语、两条安装路径与媒体    | tests/docs.spec.ts
 * #29、#30         | 原生派单、工具、轨迹与旧会话    | draft-worker-session、draft-card-trace.spec.tsx
 * #32              | 单框矫正、名单同步、急停与同源  | workbench.spec.tsx、backend、release-restart、http-tailscale
 * #34              | 入站图片、只读历史、冻结参数    | inbound-images、media-render.spec.tsx、本文件 ToolsService
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context } from '@deepseek-ai/cordis'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../../src/app/http.ts'
import { draftModel } from '../../src/app/draft-model.ts'
import { WORKER_PRESET } from '../../src/app/sessions.ts'
import { inheritedWorkTools } from '../../src/app/worker-tools.ts'
import { MemoryCenter } from '../../src/brain/memory/center.ts'
import { AccountMemoryStore, SoulWriteForbidden } from '../../src/brain/memory/store.ts'
import { createBrain } from '../../src/brain/orchestrator.ts'
import { Dws } from '../../src/channels/dingtalk/dws.ts'
import { draftBin, workerBin, writeEnvironment } from '../../src/infra/environment.ts'
import { AvatarProxy, avatarPrefix, decodeAvatarMediaId } from '../../src/channels/dingtalk/avatar.ts'
import { WorkbenchSettingsDrawer } from '../../src/client/channels/dingtalk/settings.tsx'
import type { Policy } from '../../src/client/channels/dingtalk/policy.ts'
import { zh } from '../../src/client/locales.ts'
import { PanelProvider } from '../../src/client/provider.tsx'
import type { T } from '../../src/client/text.ts'
import { DingTalk } from '../../src/dingtalk/service.ts'
import { draftSessionId, formatDraftSessionTitle } from '../../src/executor/turn.ts'
import { MediaProxy, mediaPrefix } from '../../src/im-core/media-proxy.ts'
import { openArchive } from '../../src/im-core/archive-store.ts'
import { SettingsSchema } from '../../src/policy.ts'
import { deferred, waitUntil } from '../fixtures/async.ts'
import { account, dm, event, fixture, historical, MockDws } from '../fixtures/dingtalk.ts'
import { scheduledHost } from '../fixtures/memory-schedule.ts'
import { startRuntime } from '../fixtures/host.ts'

const ROOT = resolve(import.meta.dirname, '../..')
const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

const jpeg = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'), Buffer.from('ffd9', 'hex')])
const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex')

function encodeSyntheticMediaId(mediaType: number, id: bigint, height: number, width: number): string {
  const bId = Buffer.alloc(9)
  bId[0] = 0xcf
  bId.writeBigUInt64BE(id, 1)
  const bH = Buffer.from([0xcd, height >> 8, height & 0xff])
  const bW = Buffer.from([0xcd, width >> 8, width & 0xff])
  return '@' + Buffer.concat([Buffer.from([0x94, mediaType]), bId, bH, bW]).toString('base64url')
}

async function openHttp(generate?: Parameters<typeof fixture>[0]) {
  const f = await fixture(generate)
  cleanup.push(f.close)
  let handle!: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  const server = createServer((req, res) => void handle(req, res)).listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => new Promise<void>(r => server.close(() => r())))
  const port = (server.address() as AddressInfo).port
  const origin = `http://127.0.0.1:${port}`
  const ctx = new Context()
  ctx.reflect.provide('webServer', { host: '127.0.0.1', port, register: (route: { handler: typeof handle }) => { handle = route.handler; return () => {} } })
  registerHttp(ctx, { dingtalk: f.service, ready: Promise.resolve() } as unknown as HttpHost)
  const sameOrigin = { 'x-orchestrator-request': '1', origin, 'sec-fetch-site': 'same-origin' }
  const req = async (method: string, route: string, body?: object, headers: Record<string, string> = sameOrigin) => {
    const res = await fetch(`${origin}/orchestrator/api/${route}`, { method, headers, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, body: await res.json() }
  }
  return { ...f, origin, sameOrigin, req }
}

describe('Item #24: native DingTalk experience, avatar proxy, settings tabs, and security gates', () => {
  it('enforces same-origin 403, single-use grant, 409 OutboundGate, drill mode, and emergency stop without manual unlock dialog', async () => {
    const f = await openHttp(async (task, input) => task === 'draft' ? { text: (input as { source: { text: string } }).source.text } : { entries: [] })
    const profile = account.profile
    f.ingest('msg-1', { text: '收到，明天按时参会。' })
    await f.service.idle()
    const draft = f.draft()
    const base = `im/dingtalk/drafts/${draft.id}`

    // Cross-origin / missing same-origin headers -> 403
    expect((await f.req('POST', `${base}/approval`, { profile, revision: draft.revision }, { 'x-orchestrator-request': '1' })).status).toBe(403)
    expect((await f.req('POST', `${base}/approval`, { profile, revision: draft.revision }, { ...f.sameOrigin, origin: 'http://evil.test' })).status).toBe(403)

    // Single-use grant binds exact content; tampered send -> 403; 409 OutboundGate blocks untrusted URL & SOUL Never rule
    const approved = await f.req('POST', `${base}/approval`, { profile, revision: draft.revision })
    expect(approved.status).toBe(200)
    expect(approved.body.grant).toEqual(expect.any(String))
    expect((await f.req('POST', `${base}/send`, { profile, revision: draft.revision, text: '[fake](https://evil.test)', grant: approved.body.grant })).status).toBe(403)
    expect((await f.req('POST', `${base}/approval`, { profile, revision: draft.revision, text: '[fake](https://evil.test)' })).status).toBe(409)
    expect(f.draft().state).toBe('blocked_for_review')

    // Auto-release + emergency stop + drill lock
    const releaseRoute = `im/dingtalk/conversations/${dm.id}/auto-release`
    expect((await f.req('POST', releaseRoute, { profile, enabled: true, confirmed: true })).status).toBe(200)
    expect((await f.req('POST', 'im/emergency-stop', {})).body).toEqual({ revoked: 1 })
    expect((await f.req('POST', 'im/mode', { mode: 'drill' })).body).toEqual({ mode: 'drill' })
    expect((await f.req('POST', releaseRoute, { profile, enabled: true, confirmed: true })).status).toBe(409)
    expect(f.dws.send).not.toHaveBeenCalled()
  })

  it('decodes MessagePack memberAvatarMediaId and enforces AvatarProxy SSRF block, bitmap verification, and disk LRU', async () => {
    const mediaId = encodeSyntheticMediaId(0, 777001n, 640, 480)
    expect(decodeAvatarMediaId(mediaId)).toMatchObject({
      ext: 'jpg', width: 480, height: 640,
      canonicalUrl: `https://static.dingtalk.com/media/${mediaId.slice(1)}_480_640.jpg`,
    })

    const cacheDir = mkdtempSync(join(tmpdir(), 'accepted-avatar-lru-'))
    cleanup.push(() => rmSync(cacheDir, { recursive: true, force: true }))
    const signal = new AbortController().signal
    let now = 10_000
    const io = {
      resolve: vi.fn(async () => [{ address: '8.8.8.8', family: 4 }]),
      request: vi.fn(async (u: URL) => u.pathname.includes('forged')
        ? { statusCode: 200, headers: { 'content-type': 'image/png' }, body: Readable.from([Buffer.from('<svg/>')]), close: vi.fn() }
        : { statusCode: 200, headers: { 'content-type': 'image/jpeg' }, body: Readable.from([jpeg]), close: vi.fn() }),
    }
    const proxy = new AvatarProxy(signal, io, () => now, { cacheDir, maxDiskEntries: 2 })

    // SSRF: non-DingTalk host & private IPs rejected
    expect(proxy.register('p1', 'https://127.0.0.1/avatar.jpg')).toBeUndefined()
    io.resolve.mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }])
    const ssrfKey = proxy.register('p1', 'https://static.dingtalk.com/media/ssrf.jpg')!.slice(avatarPrefix.length)
    expect(await proxy.read('p1', ssrfKey, signal)).toBeUndefined()

    // Forged image rejected
    const forgedKey = proxy.register('p1', 'https://static.dingtalk.com/media/forged.jpg')!.slice(avatarPrefix.length)
    expect(await proxy.read('p1', forgedKey, signal)).toBeUndefined()

    // True disk LRU: read A, read B, touch A from disk, write C -> evicts B, retains A & C
    const urlA = 'https://static.dingtalk.com/media/a.jpg'
    const urlB = 'https://static.dingtalk.com/media/b.jpg'
    const urlC = 'https://static.dingtalk.com/media/c.jpg'
    const fileOf = (u: string) => join(cacheDir, `${createHash('sha256').update('p1').update('\0').update(u).digest('hex')}.img`)
    expect(await proxy.read('p1', proxy.register('p1', urlA)!.slice(avatarPrefix.length), signal)).toEqual({ type: 'image/jpeg', body: jpeg })
    now += 10_000
    expect(await proxy.read('p1', proxy.register('p1', urlB)!.slice(avatarPrefix.length), signal)).toEqual({ type: 'image/jpeg', body: jpeg })
    now += 10_000
    const reader = new AvatarProxy(signal, io, () => now, { cacheDir, maxDiskEntries: 2 })
    expect(await reader.read('p1', reader.register('p1', urlA)!.slice(avatarPrefix.length), signal)).toEqual({ type: 'image/jpeg', body: jpeg })
    now += 10_000
    expect(await proxy.read('p1', proxy.register('p1', urlC)!.slice(avatarPrefix.length), signal)).toEqual({ type: 'image/jpeg', body: jpeg })
    expect(existsSync(fileOf(urlA))).toBe(true)
    expect(existsSync(fileOf(urlB))).toBe(false)
    expect(existsSync(fileOf(urlC))).toBe(true)
  })

  it('keeps the Mac DingTalk settings drawer strictly limited to 4 real tabs with zero manual unlock copy', () => {
    const t = ((key: string) => zh[key as keyof typeof zh] ?? key) as unknown as T
    const policy = {
      channel: { account, connectionState: 'connected', loggedIn: true, historyIncomplete: false },
      settings: { mode: 'normal', filterEnterpriseBots: true, filterServiceAccounts: true, releases: [], blocked: [] },
      mode: 'normal', label: '已连接', busy: false, error: undefined,
      setMode: vi.fn(), filter: vi.fn(), release: vi.fn(), stop: vi.fn(), block: vi.fn(),
    } as unknown as Policy
    const html = renderToStaticMarkup(createElement(PanelProvider, { t, children: createElement(WorkbenchSettingsDrawer, { close: () => {}, policy, items: [] }) }))
    const navMatch = html.match(/<nav[^>]*im-settings-tabs[^>]*>([\s\S]*?)<\/nav>/)
    expect(navMatch).not.toBeNull()
    const labels = [...navMatch![1]!.matchAll(/<span>([^<]+)<\/span>/g)].map(m => m[1])
    expect(labels).toEqual(['常规与协作', '安全与门禁', '本地技能', '灵魂与记忆'])
    expect(html).not.toMatch(/解锁发送审核|发送审核密钥/)
  })
})

describe('Item #25 + #28: DSH 0.3.0-rc.4 host config and DeepSeek account routing', () => {
  it('routes to deepseek-account when catalog.default is unroutable deepseek-official and never reports Draft unavailable', async () => {
    const routed: { provider: string; model: string }[] = []
    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    ctx.reflect.provide('modelController', {
      catalog: vi.fn(async () => ({
        default: { provider: 'deepseek-official', model: 'deepseek-flash' },
        routableProviders: ['deepseek-account'],
        groups: [{ id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'deepseek-flash', name: 'Flash' }] }],
        failures: [],
      })),
    })
    ctx.reflect.provide('llm', {
      resolveCallConfig: vi.fn(async cfg => cfg),
      stream: vi.fn((req: { provider: string; model: string }) => {
        routed.push({ provider: req.provider, model: req.model })
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'text-delta', index: 0, text: '{"text":"收到，已确认。"}' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      }),
    })
    const gen = draftModel(ctx, () => SettingsSchema.parse({}))
    const res = await gen('draft', { prompt: 'hi' }, new AbortController().signal)
    expect(res).toEqual({ text: '收到，已确认。' })
    expect(routed).toEqual([{ provider: 'deepseek-account', model: 'deepseek-flash' }])
  })

  it('pins DSH 0.3.0-rc.4 and unlocks llm-deepseek, llm-deepseek-account, and dingtalkModelJobs=true', async () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    expect(pkg.engines.dsh).toBe('^0.3.0-rc.4')
    const { PINNED_DSH_VERSION, configureModel } = await import(new URL('../../scripts/dsh-im-superagent-model.mjs', import.meta.url).href)
    expect(PINNED_DSH_VERSION).toBe('0.3.0-rc.4')

    const require = createRequire(import.meta.url)
    const yaml = createRequire(require.resolve('@deepseek-ai/dsh-settings/package.json'))('js-yaml')
    const dir = mkdtempSync(join(tmpdir(), 'accepted-host-cfg-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const patch = join(dir, 'cordis.patch.yml')
    writeFileSync(patch, yaml.dump([
      { id: 'webserver', config: { host: '127.0.0.1', port: 58801 } },
      { id: 'dsh-superagent', config: { dingtalkEnabled: true, dingtalkModelJobs: false, stateDir: join(dir, 'state'), memoryDir: join(dir, 'memory') } },
      { id: 'llm', disabled: true }, { id: 'llm-deepseek', disabled: true }, { id: 'llm-deepseek-account', disabled: true }, { id: 'llm-pi-ai', disabled: true },
    ]), { mode: 0o600 })
    configureModel({ patch, settings: join(dir, 'missing.yaml'), enable: false, port: 58801, dataDir: dir, yaml })
    const rows = yaml.load(readFileSync(patch, 'utf8')) as { id: string; disabled?: boolean; config?: Record<string, unknown> }[]
    expect(rows.find(r => r.id === 'dsh-superagent')?.config?.dingtalkModelJobs).toBe(true)
    expect(rows.some(r => ['llm', 'llm-deepseek', 'llm-deepseek-account'].includes(r.id) && r.disabled)).toBe(false)
    expect(rows.find(r => r.id === 'llm-pi-ai')?.disabled).toBe(true)
  })
})

describe('Item #26 + #30: Orca single-track account memory and zero jargon UI', () => {
  it('uses one durable native Schedule task and consumes each receipt once without model or timer polling', async () => {
    const root = mkdtempSync(join(tmpdir(), 'accepted-schedule-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const first = await scheduledHost(root)
    cleanup.push(first.close)
    const [task] = await first.schedule.catalog()
    expect(task).toMatchObject({ title: '记忆定期整理', kind: 'daily', time: '03:00:00.000', status: 'active',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      target: { kind: 'new_once', create: { cwd: join(root, 'memory-schedule'), agentPreset: 'dsh-superagent-memory' } } })
    expect(new Date(task!.scheduledAt).getHours()).toBe(3)
    const id = task!.id
    await first.schedule.edit({ id, action: 'update', patch: { active: false, title: '自定义整理时间' } })
    await first.close()
    const next = await scheduledHost(root)
    cleanup.push(next.close)
    expect(await next.schedule.catalog()).toMatchObject([{ id, status: 'paused', title: '自定义整理时间' }])
    await next.schedule.edit({ id, action: 'update', patch: { active: true } })
    const memory = next.runtime.dingtalk.memories
    for (const text of ['项目负责人：旧', '项目负责人：新', '先给结论', '结论先行。']) await memory.remember({ text })
    expect(memory.listEntries()).toHaveLength(4)
    expect(await next.schedule.run({ id })).toMatchObject({ lastDelivery: { messageId: expect.any(String) } })
    await waitUntil(() => memory.steward().runs === 1)
    expect(memory.listEntries().map(entry => entry.text)).toEqual(['结论先行。', '项目负责人：新'])
    expect(readFileSync(join(memory.root, 'memory/archive.md'), 'utf8')).toMatch(/先给结论[\s\S]*项目负责人：旧/)
    expect(next.restrict).toHaveBeenCalledWith({ allow: [] })
    expect(next.flush).toHaveBeenCalled()
    expect(next.model).not.toHaveBeenCalled()
    await next.close()
    const last = await scheduledHost(root)
    cleanup.push(last.close)
    expect(await last.schedule.catalog()).toMatchObject([{ id, target: { kind: 'session' } }])
    expect(last.runtime.dingtalk.memories.steward().runs).toBe(0)
    for (const file of ['app/memory-schedule', 'brain/memory/maintainer', 'brain/memory/center', 'app/runtime'])
      expect(readFileSync(join(ROOT, 'src', file + '.ts'), 'utf8')).not.toMatch(/setInterval|setTimeout/)
  })

  it('propagates MEMORY.md across conversations, hard-protects SOUL.md, and never creates legacy entry table', async () => {
    const root = mkdtempSync(join(tmpdir(), 'accepted-orca-mem-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const injections: string[] = []
    const brain = createBrain(root, async (task, input) => {
      if (task === 'draft') {
        injections.push(String((input as { injection?: string }).injection ?? ''))
        return { text: '好的，已记下。' }
      }
      return { entries: [{ file: 'people', key: 'cm', text: '陈明负责交付评审' }] }
    }, 'dingtalk', true)
    cleanup.push(() => brain.memory.close())

    await brain.memory.saveSoul('# 灵魂\n\n## 绝不越界\n- 禁止口头承诺折扣\n', 0)
    const soulBefore = readFileSync(join(root, 'SOUL.md'))

    // Conversation A correction writes dated one-liner to MEMORY.md + topic detail to memory/people.md
    await brain.memory.submitCorrection({
      draftId: 'convA-d1', feedback: '所有排期回复末尾必须附带「如需调整随时告知」', action: 'memory',
      topic: 'people.md', topicDetail: '陈明偏好先看结论',
    })
    expect(readFileSync(join(root, 'MEMORY.md'), 'utf8')).toMatch(/^- \d{4}-\d{2}-\d{2} .*如需调整随时告知/m)
    expect(readFileSync(join(root, 'memory', 'people.md'), 'utf8')).toContain('陈明偏好先看结论')

    // Brand-new conversation B automatically receives conversation A's MEMORY.md
    const draftB = await brain.submitInbound({
      id: 'convB-d1', scope: { account: account.profile, conversation: 'conv-B-distinct', participants: ['D-lin'] },
      conversationTitle: '林夏', source: { id: 'm-b', at: Date.now(), sender: '林夏', senderId: 'D-lin', text: '同步一下排期', own: false },
      context: [],
    }, new AbortController().signal)
    expect(draftB.kind).toBe('reply')
    expect(injections[0]).toContain('如需调整随时告知')

    // Steward cannot mutate SOUL.md (throws SoulWriteForbidden and bytes remain identical)
    const store = new AccountMemoryStore(root)
    try {
      await expect(store.commit('steward', store.readAccount().revision, 'steward soul tamper', d => { d.soul = '# tampered' }))
        .rejects.toBeInstanceOf(SoulWriteForbidden)
    } finally { store.close() }
    await brain.memory.organize(brain.memory.readAccount().revision)
    expect(sha(readFileSync(join(root, 'SOUL.md')))).toBe(sha(soulBefore))

    // Single-track zero residue: no legacy entry table in .ledger.sqlite
    expect(existsSync(join(root, '.ledger.sqlite'))).toBe(false)

    // Ensure MemoryCenter instance also exposes clean API without touching SOUL.md
    const center = new MemoryCenter(root, async () => ({ entries: [] }), 'dingtalk')
    try {
      expect(center.hardGuards()).toEqual(['禁止口头承诺折扣'])
    } finally { center.close() }
  })

  it('keeps product UI copy free of internal engineering jargon', () => {
    const uiFiles = [
      'locale/zh.json', 'src/client/locales.ts', 'src/client/memory/center.tsx',
      'src/client/memory/views.tsx', 'src/client/channels/dingtalk/settings.tsx',
    ]
    for (const rel of uiFiles) {
      const content = readFileSync(join(ROOT, rel), 'utf8')
      expect(content, rel).not.toMatch(/Steward|写者与红线守卫|透明与闭环验证|解锁发送审核|发送审核密钥/)
    }
  })
})

describe('Item #29 + #30: native SuperAgent dispatch, full worker tools, 钉钉工作台 trace, and no direct IM writes', () => {
  it('dispatches via native DshExecutor -> dsh-superagent-worker under 钉钉工作台, binds workerSessionId early, and blocks direct IM writes', async () => {
    // Static architecture guard: zero forecastUrl hardcode & zero dsh-superagent-drafter preset
    const patchYaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
    expect(patchYaml).toContain('id: dsh-superagent-worker')
    expect(patchYaml).not.toContain('dsh-superagent-drafter')
    expect(readFileSync(join(ROOT, 'src/app/worker-tools.ts'), 'utf8')).not.toContain('forecastUrl')

    const host = await startRuntime()
    cleanup.push(host.stop)
    const { effects, executor } = host.runtime
    const archive = openArchive(host.directory)
    cleanup.push(() => archive.close())
    const dws = new MockDws()
    const service = new DingTalk(archive.db, archive.atomic, dws, async () => ({ entries: [] }), join(host.directory, 'memory'),
      Date.now, 20, () => {}, account.profile, true, undefined, 50, true, undefined, executor)
    cleanup.push(() => service.stop())

    // Configure SOUL + MEMORY + local enabled SKILL.md
    await service.memories.saveSoul('# 灵魂\n\n## 工作方式\n- 简洁明确\n', 0)
    await service.memories.remember({ text: '会议确认注明会议室', date: '2026-12-18' }, 1)
    const skillDir = join(host.directory, 'local-skill')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: meeting-rule\ndescription: 会议确认规范\n---\n包含核对码')
    const savedSkill = service.memories.skills.save({ sourcePath: skillDir, enabled: true })
    expect(service.memories.skills.enabled()).toMatchObject([{ id: savedSkill.id, name: 'im-' + savedSkill.id }])

    const enqueueSpy = vi.spyOn(effects, 'enqueue')
    const wsSpy = vi.spyOn(host.ctx.workspaceRegistry, 'create')
    const hold = deferred<string>()
    host.hooks.draft = hold.promise

    try {
      service.start()
      await waitUntil(() => service.status().connectionState === 'connected')
      service.ingest(account, historical('native-1', Date.now()))
      await waitUntil(() => host.deliveries.mock.calls.some(([c]) => c.sessionId.startsWith('im-draft-')))

      const draft = service.messages(dm.id, account.profile).drafts[0]!
      const sid = draftSessionId(draft.id)
      expect(draft).toMatchObject({ state: 'generating', workerSessionId: sid })
      expect(enqueueSpy).toHaveBeenCalledWith('launch', expect.any(String), { draft: expect.any(String) })
      expect(wsSpy).toHaveBeenCalledWith(join(host.directory, 'im-workspaces', 'dingtalk'), '钉钉工作台')
      expect(host.controller.create).toHaveBeenCalledWith({ sessionId: sid, workspaceId: join(host.directory, 'im-workspaces', 'dingtalk'), agentPreset: WORKER_PRESET })
      expect(formatDraftSessionTitle('dm', '陈明', new Date(2026, 11, 19, 10, 30).getTime())).toBe('私聊 · 陈明 · 10:30')
      expect(formatDraftSessionTitle('group', '评审群', new Date(2026, 11, 19, 10, 30).getTime())).toBe('群聊 · 评审群 · 10:30')

      // Full native worker tools retained; zero IM or orchestrator_* tools registered
      const agent = host.ctx.agents.get(sid)!
      expect(inheritedWorkTools(agent)).toEqual(expect.arrayContaining(['bash', 'read', 'write', 'edit', 'glob', 'grep', 'skill', 'web_search', 'web_fetch', 'todo_write']))
      expect([...host.tools.get(sid)!.keys()]).toEqual(['im_memory'])

      // Direct IM, loopback, IM OpenAPI, and host SOUL.md tampering denied via the live agent tool guard
      const guard = vi.mocked(agent.ctx.tools.guard).mock.calls[0]![0]
      for (const [tool, input] of [
        ['orchestrator_send', {}],
        ['dws_send', {}],
        ['bash', { command: 'dws +messages-send --as user' }],
        ['bash', { command: 'curl https://api.dingtalk.com/v1/send' }],
        ['bash', { command: 'curl http://127.0.0.1:58199/orchestrator/api/im/status' }],
        ['web_fetch', { url: 'https://open.feishu.cn/open-apis/im/v1/messages' }],
        ['write', { file_path: join(host.directory, 'memory', 'SOUL.md'), content: 'hack' }],
      ] as const) {
        expect(guard({ name: tool, arguments: input } as never), tool).toBeTypeOf('string')
      }

      hold.resolve('已确认收到。')
      await service.idle()
      expect(service.messages(dm.id, account.profile).drafts[0]).toMatchObject({ state: 'pending_review', text: '已确认收到。' })
      expect(dws.send).not.toHaveBeenCalled()
    } finally {
      hold.resolve('end')
    }
  })

  it('auto-upgrades legacy dsh-superagent-drafter sessions on gateway/internal without infinite retry loops', async () => {
    const host = await startRuntime()
    cleanup.push(host.stop)
    const draftId = 'legacy-accept-123456'
    const legacySid = draftSessionId(draftId)
    const bound = vi.fn()
    const error = { code: 'gateway/internal', message: `resume failed for session "${legacySid}": RemoteError: Unknown agent preset: dsh-superagent-drafter` }
    host.controller.resolveAgent.mockResolvedValueOnce({ error })
    const first = await host.runtime.executor.runDraft({
      draftId, revision: 1, channel: 'dingtalk', conversationKind: 'dm', conversationTitle: '陈明',
      at: Date.now(), promptInput: { source: 'test' }, memory: '<memory/>', skills: [], onSessionBound: bound,
    }, new AbortController().signal)
    expect(first.workerSessionId).not.toBe(legacySid)
    expect(bound).toHaveBeenCalledWith(first.workerSessionId)
    expect(host.controller.create).toHaveBeenCalledWith(expect.objectContaining({ sessionId: first.workerSessionId, agentPreset: WORKER_PRESET }))

    // Second turn reuses upgraded -worker session directly without touching legacySid again
    host.controller.resolveAgent.mockClear()
    const second = await host.runtime.executor.runDraft({
      draftId, revision: 2, workerSessionId: first.workerSessionId, channel: 'dingtalk', conversationKind: 'dm',
      conversationTitle: '陈明', at: Date.now(), promptInput: { source: 'test2' }, memory: '<memory/>', skills: [],
    }, new AbortController().signal)
    expect(second.workerSessionId).toBe(first.workerSessionId)
    expect(host.controller.resolveAgent).not.toHaveBeenCalledWith(legacySid)
  })

  it('keeps offline gates free of live LLM calls and compresses default verify:live-core to single-draft smoke', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    for (const key of ['guard', 'test:im', 'test:legacy', 'verify', 'verify:full', 'smoke:pack', 'e2e']) {
      expect(String(pkg.scripts[key]), key).not.toContain('verify-core-live')
    }
    const verifyScript = readFileSync(join(ROOT, 'scripts/verify.mjs'), 'utf8')
    expect(verifyScript).not.toContain('verify-core-live')
    const liveScript = readFileSync(join(ROOT, 'scripts/verify-core-live.mjs'), 'utf8')
    expect(liveScript).toContain("process.argv.includes('--full')")
  })
})

it('Item #32 keeps correction and release changes on the same Serve origin through stop and drill', async () => {
  const f = await openHttp()
  const host = 'workbench.example.ts.net'
  const serve = { ...f.sameOrigin, origin: 'https://' + host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https' }
  const post = (path: string, body: object, headers = serve) => f.req('POST', path, body, headers)
  const profile = account.profile
  const policy = 'im/dingtalk/release-policy'
  const toggle = `im/dingtalk/conversations/${dm.id}/auto-release`
  const enable = { profile, enabled: true, confirmed: true }
  f.ingest('initial')
  await f.service.idle()
  const { id, revision } = f.draft()
  const correct = `im/dingtalk/drafts/${id}/correct`
  const input = { profile, revision, correctionFeedback: 'Start with the deadline' }
  for (const headers of [{ ...serve, 'tailscale-funnel-request': '?1' }, { ...serve, origin: 'https://other.example.ts.net' }]) {
    expect((await post(correct, input, headers)).status).toBe(403)
    expect((await post(toggle, enable, headers)).status).toBe(403)
  }
  expect(f.service.memories.listEntries()).toEqual([])
  expect(f.service.releases.settings().releasePolicy.whitelist).toEqual([])
  expect(await post(correct, input)).toMatchObject({ status: 200, body: { action: 'memory' } })
  await f.service.idle()
  expect(f.draft().revision).toBe(revision + 1)
  expect(f.service.memories.listEntries().map(entry => entry.text)).toEqual([input.correctionFeedback])

  expect((await post(toggle, enable)).body.releasePolicy.whitelist).toEqual([dm.id])
  expect((await post(policy, { profile, globalEnabled: true, confirmed: true })).status).toBe(200)
  const denied = await post(policy, { profile, id: dm.id, rule: 'blacklist' })
  expect(denied.body).toMatchObject({ releasePolicy: { globalEnabled: true, whitelist: [], blacklist: [dm.id] }, releases: [] })
  f.advance(1)
  f.ingest('blacklisted')
  await f.service.idle()
  expect(f.draft().state).toBe('pending_review')
  expect((await post(toggle, enable)).body).toMatchObject({
    releasePolicy: { whitelist: [dm.id], blacklist: [] }, releases: [{ id: dm.id }],
  })
  expect((await post('im/emergency-stop', {})).body).toEqual({ revoked: 1 })
  expect((await post(toggle, enable)).status).toBe(409)
  const resume = { profile, resume: true, confirmed: true }
  expect((await post(policy, resume)).status).toBe(200)
  expect((await post('im/mode', { mode: 'drill' })).status).toBe(200)
  expect((await post(policy, resume)).status).toBe(409)
  expect(f.service.releases.settings()).toMatchObject({ releasePaused: true, releases: [], releasePolicy: { whitelist: [dm.id] } })
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('Item #34 delivers cached pixels to the native Worker inbox and limits history images to the remaining quota', async () => {
  vi.spyOn(Dws.prototype, 'account').mockResolvedValue({ loggedIn: false })
  const host = await startRuntime(undefined, { cli: '/usr/bin/true', profile: account.profile })
  cleanup.push(host.stop)
  const serviceDir = mkdtempSync(join(host.directory, 'inbound-'))
  const archive = openArchive(serviceDir)
  cleanup.push(() => archive.close())
  const body = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGZ0AAAAASUVORK5CYII=', 'base64')
  const download = vi.fn(async () => ({ type: 'image/png' as const, body }))
  const dws = Object.assign(new MockDws(), { media: new MediaProxy(host.runtime.lifetime, download) })
  const service = new DingTalk(archive.db, archive.atomic, dws, async () => ({ entries: [] }), join(serviceDir, 'memory'),
    Date.now, 20, () => {}, account.profile, true, undefined, 50, true, undefined, host.runtime.executor)
  cleanup.push(() => service.stop())
  const ref = { attachmentId: sha(body), bytes: body.length, mediaType: 'image/png', width: 1, height: 1 }
  const saveImages = vi.fn(async () => [ref])
  const saveImage = vi.fn(async () => ref)
  const read = vi.spyOn(Dws.prototype, 'readHistory').mockResolvedValue({ bitmap: { type: 'image/png', body } })
  vi.spyOn(host.runtime.dingtalk, 'status').mockReturnValue({ ...host.runtime.dingtalk.status(), loggedIn: true, account })
  const hold = deferred<string>()
  host.hooks.draft = hold.promise
  cleanup.push(() => hold.resolve('done'))
  const ensure = host.runtime.sessions.ensure.bind(host.runtime.sessions)
  vi.spyOn(host.runtime.sessions, 'ensure').mockImplementation(async (...args) => {
    const agent = await ensure(...args)
    agent.ctx.reflect.provide('attachments', { saveImages, saveImage })
    return agent
  })
  service.start()
  await waitUntil(() => service.status().connectionState === 'connected')
  const conversation = 'cid/Demo+Img='
  const raw = event('test-image', { text: '看看 [图片消息](mediaId=$demoPic01) 注意：如需下载使用 dws chat message download-media 命令下载' })
  dws.listeners.get('all-direct')!.receive({ ...raw, conversation_id: conversation })
  await waitUntil(() => host.deliveries.mock.calls.length > 0)
  const sid = host.deliveries.mock.calls[0]![0].sessionId
  const args = { command: 'dws chat message download-media', messageId: 'history' }
  const history = () => host.runTool(sid, 'dws_read', args)
  const tool = host.tools.get(sid)!.get('dws_read')! as unknown as { output: { render(args: unknown, value: unknown): unknown } }
  expect(read).not.toHaveBeenCalled()
  const result = await history()
  expect(tool.output.render(args, result)).toEqual([{ type: 'text', text: JSON.stringify({ image: ref }) }, { type: 'image', attachment: ref }])
  expect(read).toHaveBeenCalledWith({ account: account.profile, conversation }, args, expect.any(AbortSignal))
  expect(saveImage).toHaveBeenCalledWith({ data: body, mediaType: 'image/png' })
  expect(await history()).toEqual({ image: ref })
  expect(await history()).toEqual({ error: 'image_limit' })
  expect(read).toHaveBeenCalledTimes(2)
  hold.resolve('done')
  await service.idle()
  expect(await history()).toEqual({ error: 'inactive_draft' })
  const page = service.messages(conversation, account.profile)
  const draft = page.drafts[0]!
  expect(draft.state).toBe('pending_review')
  expect(saveImages).toHaveBeenCalledWith([{ data: body, mediaType: 'image/png' }])
  const agent = host.agents.get(draft.workerSessionId!)!
  const content = agent.followup.mock.calls[0]![0].content
  expect(content).toEqual([{ type: 'text', text: expect.stringContaining('看看 [图片]') }, { type: 'image', attachment: ref }])
  expect(JSON.stringify(content)).not.toMatch(/download-media|mediaId|demoPic01|base64/)
  const key = page.messages[0]!.media!.$demoPic01!.slice(mediaPrefix.length)
  expect((await service.media(key, host.runtime.lifetime))?.body).toEqual(body)
  expect(download).toHaveBeenCalledTimes(1)
  expect(dws.send).not.toHaveBeenCalled()
  expect(await host.runTool(agent.id, 'im_memory', { action: 'update_soul', rule: 'bad', rationale: 'bad' })).toEqual({ error: 'owner_only' })
})

it('Item #34 runs frozen DSH shell calls with IM shims while host dws_read reaches the original executable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'draft-shell-'))
  cleanup.push(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) })
  for (const cli of ['dws', 'lark-cli']) {
    writeFileSync(join(dir, cli), `#!/bin/sh
echo "$3 $4" >> "$0.ran"
echo '{"chats":[{"conversationId":"fixture"}]}'
`, { mode: 0o700 })
  }
  // Simulate a host reload with stale shims before the real executables.
  await writeEnvironment({ stateDir: dir, repository: '' }, [])
  vi.stubEnv('PATH', [draftBin(dir), workerBin(dir), dir, process.env.PATH].join(':'))
  vi.spyOn(Dws.prototype, 'account').mockResolvedValue({ loggedIn: false })
  const host = await startRuntime(undefined, { cli: 'dws', profile: account.profile }, dir)
  cleanup.push(host.stop)
  const { runtime } = host
  vi.spyOn(runtime.dingtalk, 'status').mockReturnValue({ ...runtime.dingtalk.status(), loggedIn: true, account })
  const hold = deferred<string>()
  host.hooks.draft = hold.promise
  const draftId = 'shell-check', sid = draftSessionId(draftId)
  const turn = runtime.executor.runDraft({ draftId, revision: 1, channel: 'dingtalk', conversationKind: 'dm',
    conversationTitle: 'fixture', scope: { account: account.profile, conversation: dm.id },
    at: Date.now(), promptInput: {}, memory: '', skills: [] }, runtime.lifetime)
  cleanup.push(async () => { hold.resolve('done'); await turn })
  await waitUntil(() => !!host.agents.get(sid)?.followup.mock.calls.length)
  const guard = vi.mocked(host.ctx.agents.get(sid)!.ctx.tools.guard).mock.calls[0]![0]
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  ctx.reflect.provide('systemPrompt', { tools: () => () => {} })
  const tools = new ToolsService(ctx)
  tools.setRoot(new NativeToolRegistry())
  tools.guard(exec => {
    expect(Object.isFrozen(exec.arguments)).toBe(true)
    return guard(exec)
  })
  tools.register({ name: 'bash', description: 'Fixture shell', parameters: { type: 'object' },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async input => {
      const { command } = input as { command: string }
      const run = spawnSync('/bin/bash', ['-c', command], { encoding: 'utf8', cwd: dir })
      return { code: run.status, stdout: run.stdout.trim() }
    } })
  const run = async (command: string) => (await tools.execute({ signal: runtime.lifetime,
    calls: [{ type: 'tool-call', id: 'shell' as never, name: 'bash', arguments: JSON.stringify({ command }) }] })).results[0]!.result
  expect(await run('echo hello')).toMatchObject({ isError: false, value: { code: 0, stdout: 'hello' } })
  expect(await run('python3 -c "print(42)"')).toMatchObject({ isError: false, value: { code: 0, stdout: '42' } })
  expect(guard({ name: 'pwsh', arguments: Object.freeze({ command: 'echo hello' }) } as never)).toBeUndefined()
  for (const cli of ['dws', 'lark-cli']) {
    vi.stubEnv('FIXTURE_CLI', cli)
    expect(await run('command -v "$FIXTURE_CLI" && "$FIXTURE_CLI" --help')).toMatchObject({
      isError: false, value: { code: 126, stdout: join(draftBin(dir), cli) },
    })
    expect(existsSync(join(dir, cli + '.ran'))).toBe(false)
  }
  expect(await host.runTool(sid, 'dws_read', { command: 'dws chat +chat-list' })).toMatchObject({ chats: [{ conversationId: 'fixture' }] })
  expect(readFileSync(join(dir, 'dws.ran'), 'utf8').trim()).toBe('chat +chat-list')
})
