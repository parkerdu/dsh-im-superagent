import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../../src/app/http.ts'
import { DingTalk } from '../../src/dingtalk/service.ts'
import { openArchive } from '../../src/im-core/archive-store.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { account, approvalDigest, dm, event, fixture, historical, testPanel } from '../fixtures/dingtalk.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const profile = account.profile
async function http(generate?: Parameters<typeof fixture>[0], reviewTimeoutMs?: number) {
  const f = await fixture(generate, undefined, true, reviewTimeoutMs)
  cleanup.push(f.close)
  const path = join(f.dir, 'skill')
  let handle!: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  const server = createServer((req, res) => void handle(req, res)).listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  const port = (server.address() as AddressInfo).port, origin = 'http://127.0.0.1:' + port
  const ctx = new Context()
  ctx.reflect.provide('webServer', { host: '127.0.0.1', port, register: (route: { handler: typeof handle }) => {
    handle = route.handler
    return () => {}
  } })
  registerHttp(ctx, { dingtalk: f.service, ready: Promise.resolve(), pickLocalSkill: async () => path } as unknown as HttpHost)
  const headers: Record<string, string> = { 'x-orchestrator-request': '1', origin, 'sec-fetch-site': 'same-origin' }
  const request = async (method: string, route: string, body?: object, status = 200, customHeaders?: Record<string, string>) => {
    const res = await fetch(origin + '/orchestrator/api/' + route, { method, headers: customHeaders ?? headers, body: JSON.stringify(body) })
    const data = await res.json()
    expect(res.status, method + ' ' + route).toBe(status)
    return data
  }
  const post = (route: string, body: object, status?: number, customHeaders?: Record<string, string>) => request('POST', route, body, status, customHeaders)
  return { ...f, request, post, path }
}
const channel = 'im/dingtalk/'
const release = channel + 'conversations/' + dm.id + '/auto-release'
it('gates real HTTP, rechecks changed content, and admits only new live drafts until emergency revocation', async () => {
  const f = await http(async (task, input) => task === 'draft' ? { text: (input as { source: { text: string } }).source.text } : { entries: [] })
  f.ingest('prior')
  await f.service.idle()
  const previous = f.draft()
  const allow = { profile, enabled: true, confirmed: true }
  await f.post(release, allow, 403, { 'x-orchestrator-request': '1' })
  await f.post(release, { ...allow, confirmed: false }, 409)
  await f.post(release, allow)
  expect(await f.request('GET', 'im/status')).toMatchObject({ mode: 'normal', activeReleases: 1, brain: { ready: true } })
  const approval = channel + 'drafts/' + previous.id + '/approval'
  const input = { profile, revision: previous.revision }
  const { grant } = await f.post(approval, input)
  const text = '[made up](https://untrusted.test)'
  await f.post(approval.replace('approval','send'), { ...input, grant, text }, 403)
  expect(f.draft()).toEqual(previous)
  await f.post(approval, { ...input, text }, 409)
  expect(f.draft().state).toBe('blocked_for_review')
  f.service.ingest(account, historical('backfill', f.time() - 1000))
  await f.service.idle()
  expect(f.dws.send).not.toHaveBeenCalled()
  f.advance(100)
  f.ingest('fresh', { text: '[ok](https://docs.example.test/a)' })
  await f.service.idle()
  expect(f.dws.send).toHaveBeenCalledTimes(1)
  expect(f.dws.send.mock.calls[0]?.[4]).toBe('fresh')
  f.advance(1)
  f.ingest('image', { text: '![image](./private.png)' })
  await f.service.idle()
  expect(f.draft()).toMatchObject({ state: 'blocked_for_review', gateIssues: expect.arrayContaining(['inline_image']) })
  expect(await f.post('im/emergency-stop', {})).toEqual({ revoked: 1 })
  f.advance(1)
  f.ingest('after')
  await f.service.idle()
  expect(f.draft().state).toBe('pending_review')
  const manual = channel + 'conversations/' + dm.id + '/'
  const message = { profile, clientMsgId: 'manual-drill', text: 'OK' }
  const approved = await f.post(manual + 'approval', message)
  await f.post('im/mode', { mode: 'drill' })
  await f.post(manual + 'send', { ...message, ...approved }, 409)
  await f.post(release, allow, 409)
  expect(f.dws.send).toHaveBeenCalledTimes(1)
  expect(f.store.db.prepare('SELECT count(*) AS n FROM dt_send').get()?.n).toBe(1)
})

it('keeps the local skill reference writable only as metadata and discloses the body on request', async () => {
  let id = ''
  const prompts: string[] = []
  const f = await http(async (task, input) => {
    if (task !== 'draft') return { entries: [] }
    prompts.push(JSON.stringify(input))
    return { text: 'Reviewed' }
  })
  mkdirSync(f.path)
  const file = join(f.path, 'SKILL.md')
  const original = '---\nname: "check"\ndescription: >-\n  Review changes\n  carefully\n---\nPrivate instructions'
  writeFileSync(file, original)
  const skills = channel + 'skills'
  const picked = await f.post(skills + '/pick-local', { kind: 'directory' })
  expect(picked).toMatchObject({ name: 'check', description: 'Review changes carefully' })
  expect((await f.request('GET', skills)).items).toEqual([])
  id = (await f.post(skills, { sourcePath: picked.sourcePath })).id
  const preview = await f.request('GET', skills)
  expect(preview.approxTokens).toBeGreaterThan(0)
  expect(preview.preview.xml).toContain(id)
  expect(preview.preview.xml).not.toContain('Private instructions')
  expect(preview.preview.xml).not.toContain(f.dir)
  f.ingest('request')
  await f.service.idle()
  expect(prompts[0]).not.toContain('Private instructions')
  expect(prompts).toHaveLength(1)
  expect(preview.preview.xml).not.toContain('read_skill')
  const available = f.service.memories.skills.enabled()
  expect(available).toMatchObject([{ name: 'im-' + id }])
  expect(available[0]!.load()).toBe(original)
  expect(f.draft().invokedSkills).toEqual([])
  const item = skills + '/' + id
  await f.request('PATCH', item, { enabled: false })
  expect(available[0]!.load).toThrow('unavailable_skill')
  const relocated = f.path + '-moved'
  renameSync(f.path, relocated)
  expect((await f.request('GET', skills)).items[0].status).toBe('missing')
  await f.request('PATCH', item, { sourcePath: relocated, enabled: true })
  await f.request('DELETE', item)
  expect((await f.request('GET', skills)).items).toEqual([])
  expect(readFileSync(join(relocated, 'SKILL.md'), 'utf8')).toBe(original)
})

it('resumes only the saved opening after interruption and never replays group creation', async () => {
  const createGroup = vi.fn(async () => {
    f.service.releases.setMode('drill')
    return 'synthetic-room'
  })
  const f = await fixture(undefined, mock => Object.assign(mock, { createGroup }))
  cleanup.push(f.close)
  const { id, grant } = f.service.groups.prepare({ profile, name: 'Project', members: ['peer'], opening: 'Welcome' }, f.auth)
  await expect(f.service.groups.create(id, grant, f.auth)).rejects.toMatchObject({ code: 'drill' })
  expect(f.service.groups.pending()).toEqual([{ id, stage: 'opening', openConversationId: 'synthetic-room' }])
  await f.service.stop()
  const next = new DingTalk(f.store.db, work => f.store.atomic(work), f.dws, async () => ({}),
    f.memory, f.time, 50, undefined, undefined, true, approvalDigest)
  cleanup.push(() => next.stop())
  next.start()
  await vi.waitFor(() => expect(next.status().historyIncomplete).toBe(false), { interval: 5 })
  const proof = testPanel(next)
  expect(next.releases.mode()).toBe('drill')
  next.releases.setMode('normal')
  await expect(next.groups.create(id, grant, proof)).rejects.toMatchObject({ status: 403 })
  await expect(next.groups.resume(id, proof)).resolves.toMatchObject({ state: 'sent' })
  await expect(next.groups.resume(id, proof)).rejects.toMatchObject({ status: 409 })
  expect(createGroup).toHaveBeenCalledTimes(1)
  expect(f.dws.send).toHaveBeenCalledTimes(1)
  expect(f.dws.send.mock.calls[0]?.[1].id).toBe('synthetic-room')
})

it('moves M0 IM rows once and leaves the orchestrator database independent', async () => {
  const f = await fixture()
  cleanup.push(f.close)
  f.ingest('legacy')
  await f.service.idle()
  const draft = f.draft()
  await f.service.stop()
  for (let n = 0; n < 2; n++) {
    const archive = openArchive(f.dir)
    try {
      expect(archive.db.prepare('SELECT id FROM dt_draft').get()?.id).toBe(draft.id)
      expect(archive.db.prepare('SELECT id FROM dt_message').get()?.id).toBe('legacy')
      expect(f.store.db.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'dt_*'").all()).toEqual([])
    } finally { archive.close() }
  }
})

it('routes three-way corrections over HTTP, propagates MEMORY.md across distinct conversations, and honors native replies', async () => {
  const prompts: { id: string; injection: string }[] = []
  const f = await http(async (kind, data) => {
    if (kind !== 'draft') return { entries: [] }
    const payload = data as { source: { id: string }; injection: string; correctionFeedback?: string }
    prompts.push({ id: payload.source.id, injection: payload.injection })
    return { text: payload.injection.includes('先给一句话结论') ? '结论：周五按期交付。\n风险：1. 压测待收口' : 'Draft' }
  })
  f.ingest('source-a')
  await f.service.idle()
  const { id, revision } = f.draft()
  const res = await f.post(channel + 'drafts/' + id + '/correct', {
    profile,
    revision,
    correctionFeedback: '给星云科技陈明同步排期时先给一句话结论，再列不超过3条风险',
    action: 'memory',
  })
  expect(res.action).toBe('memory')
  expect(res.entry.text).toContain('星云科技陈明')
  await f.service.idle()
  expect(f.draft()).toMatchObject({ revision: 2, state: 'pending_review', memory: { sources: expect.arrayContaining(['MEMORY.md']) } })

  // Switch to a completely different conversation B (林夏) and verify MEMORY.md takes effect immediately!
  f.advance(100)
  f.dws.listeners.get('all-direct')!.receive({
    type: 'user_im_message_receive_o2o_all',
    conversation_id: 'conv-linxia',
    conversation_title: '林夏',
    message_id: 'source-b',
    sender: '林夏',
    sender_open_dingtalk_id: 'D-linxia',
    content: '同步一下排期',
    timestamp: f.time(),
  })
  await f.service.idle()
  const draftB = f.draft('conv-linxia')
  expect(draftB.text).toContain('结论：周五按期交付')
  expect(draftB.memory?.sources).toContain('MEMORY.md')
  expect(prompts.find(p => p.id === 'source-b')?.injection).toContain('星云科技陈明')

  // Native reply closes draft A without sending via DWS
  f.dws.listeners.get('all-direct')!.receive({ ...event('native', { own: true, at: f.time() }), replyTo: 'source-a' })
  expect((await f.request('GET', channel + 'replies')).items.find((d: { id: string }) => d.id === id)?.state).toBe('replied_externally')
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('keeps bot filters scoped, restores the chosen contact, and never releases a draft after a stop during generation', async () => {
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const f = await http(async (task, input) => {
    if (task !== 'draft') return { entries: [] }
    if ((input as { source: { id: string } }).source.id === 'delayed') {
      started.resolve()
      await resume.promise
    }
    return { text: 'Response' }
  })
  cleanup.push(() => resume.resolve())
  const bot = (id: string) => f.dws.listeners.get('all-direct')!.receive({ ...event(id, { at: f.time() }), senderType: 'robot' })
  bot('ignored')
  expect(f.service.blocked()).toEqual([{ id: dm.id, reason: 'bot' }])
  expect(f.store.db.prepare('SELECT count(*) AS n FROM dt_job').get()?.n).toBe(0)
  await f.post(channel + 'conversations/' + dm.id + '/block', { profile, blocked: false })
  bot('restored')
  await f.service.idle()
  expect(f.draft().replyTo).toBe('restored')
  await f.post(release, { profile, confirmed: true, enabled: true })
  f.ingest('delayed')
  await started.promise
  await f.post('im/emergency-stop', {})
  resume.resolve()
  await f.service.idle()
  expect(f.dws.send).not.toHaveBeenCalled()
  expect(f.service.messages(dm.id, profile).drafts.find(d => d.replyTo === 'delayed')?.state).toBe('pending_review')
})

it('protects versioned account memory HTTP routes including SOUL.md, entries, topics, organize and rollback', async () => {
  const f = await http()
  await f.request('PUT', 'memory/soul', { raw: '# 灵魂\n\n## 我是谁\n协作分身\n', baseRevision: 0 })
  await f.request('PUT', 'memory/soul', { raw: 'Stale', baseRevision: 0 }, 409)
  const entry = await f.post('memory/entries', { text: '每周四汇总阻塞项', topic: 'journal.md', baseRevision: 1 })
  await f.request('PUT', 'memory/topics/people.md', { content: '## 陈明\n- 看重确定性\n', baseRevision: 2 })
  await f.post('memory/organize', { baseRevision: 3 })
  const snapshots = await f.request('GET', 'memory/snapshots')
  expect(snapshots.items.map((item: { revision: number }) => item.revision)).toEqual([4, 3, 2, 1])
  const rev2 = snapshots.items.find((item: { revision: number }) => item.revision === 2)
  await f.post('memory/rollback', { snapshotId: rev2.id, baseRevision: 4 })
  expect((await f.request('GET', 'memory/topics')).items).toEqual([])
  expect((await f.request('GET', 'memory/entries')).items).toMatchObject([{ id: entry.entry.id, text: '每周四汇总阻塞项' }])
  await f.post('memory/rollback', { snapshotId: rev2.id, baseRevision: 0 }, 409)
})

it('permits an immediate stop and drill and requires same-origin browser headers to resume', async () => {
  const f = await http()
  expect(await f.post('im/mode', { mode: 'drill' })).toEqual({ mode: 'drill' })
  await f.post('im/emergency-stop', {})
  await f.post('im/mode', { mode: 'normal' }, 403, { 'x-orchestrator-request': '1' })
  expect((await f.request('GET', 'im/status')).mode).toBe('drill')
  expect(await f.post('im/mode', { mode: 'normal' })).toEqual({ mode: 'normal' })
})

it('rechecks committed SOUL.md Never guards after approval, consuming only a matching grant before recording a refusal', async () => {
  const f = await http()
  f.ingest('review')
  await f.service.idle()
  const before = f.draft()
  expect(before.state).toBe('pending_review')
  const path = channel + 'drafts/' + before.id
  const input = { profile, revision: before.revision }
  const expired = await f.post(path + '/approval', input)
  f.advance(30_001)
  const valid = await f.post(path + '/approval', input)
  await f.request('PUT', 'memory/soul', { raw: '# 灵魂\n\n## 绝不越界\n- 不得超过 3 字\n', baseRevision: 0 })
  for (const auth of [expired, { grant: 'invalid' }, {}]) {
    await f.post(path + '/send', { ...input, ...auth }, 403)
    expect(f.draft()).toEqual(before)
  }
  expect(await f.post(path + '/send', { ...input, ...valid }, 409)).toMatchObject({ error: 'blocked_for_review' })
  const blocked = f.draft()
  expect(blocked).toMatchObject({ state: 'blocked_for_review', gateIssues: ['soul_never_violation'] })
  await f.post(path + '/send', { ...input, ...valid }, 403)
  expect(f.draft()).toEqual(blocked)
  await f.post(path + '/approval', input, 409)
  f.advance(1)
  f.ingest('new')
  await f.service.idle()
  expect(f.draft()).toMatchObject({ replyTo: 'new', state: 'blocked_for_review', gateIssues: ['soul_never_violation'] })
  expect(f.dws.send).not.toHaveBeenCalled()
  expect(f.store.db.prepare('SELECT count(*) AS n FROM dt_send').get()?.n).toBe(0)
})

it('fails closed over HTTP on an overdue or rejected SOUL.md guard read and ignores late success', async () => {
  const f = await http(undefined, 40)
  await f.request('PUT', 'memory/soul', { raw: '# 灵魂\n\n## 绝不越界\n- 回复不超过 100 字\n', baseRevision: 0 })
  f.ingest('slow')
  await f.service.idle()
  const { id, revision } = f.draft()
  const path = channel + 'drafts/' + id
  const input = { profile, revision }
  const original = f.service.memories.listHardGuards.bind(f.service.memories)
  const read = vi.spyOn(f.service.memories, 'listHardGuards')
  const approved = await f.post(path + '/approval', input)
  let finished = false
  read.mockImplementationOnce(async () => {
    const guards = await original()
    await delay(180)
    finished = true
    return guards
  })
  const start = performance.now()
  const response = await f.post(path + '/send', { ...input, ...approved }, 409)
  expect(performance.now() - start).toBeGreaterThanOrEqual(35)
  expect(finished).toBe(false)
  expect(response).toMatchObject({ error: 'blocked_for_review' })
  expect(f.draft()).toMatchObject({ state: 'blocked_for_review', gateIssues: ['policy_timeout'] })
  await vi.waitFor(() => expect(finished).toBe(true), { interval: 10 })
  const retry = await f.post(path + '/approval', input)
  read.mockRejectedValueOnce(new Error('guard storage unavailable'))
  await f.post(path + '/send', { ...input, ...retry }, 409)
  expect(f.draft()).toMatchObject({ state: 'blocked_for_review', gateIssues: ['policy_unavailable'] })
  expect(f.dws.send).not.toHaveBeenCalled()
  expect(f.store.db.prepare('SELECT count(*) AS n FROM dt_send').get()?.n).toBe(0)
})

it('revokes an automatic send while its final SOUL.md guard read is in flight', async () => {
  const f = await http()
  f.ingest('prior')
  await f.service.idle()
  await f.post(release, { profile, enabled: true, confirmed: true })
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  cleanup.push(() => resume.resolve())
  const original = f.service.memories.listHardGuards.bind(f.service.memories)
  let reviews = 0
  vi.spyOn(f.service.memories, 'listHardGuards').mockImplementation(async () => {
    const guards = await original()
    if (++reviews === 2) {
      started.resolve()
      await resume.promise
    }
    return guards
  })
  f.advance(1)
  f.ingest('in-flight')
  await started.promise
  expect(await f.post('im/emergency-stop', {})).toEqual({ revoked: 1 })
  resume.resolve()
  await f.service.idle()
  expect(f.draft()).toMatchObject({ replyTo: 'in-flight', state: 'pending_review' })
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('learns the optional dismissal reason through HTTP and supplies it on later drafts without delivery', async () => {
  const f = await http(async (task, input) => {
    if (task !== 'draft') return { entries: [] }
    return (input as { injection: string }).injection.includes('系统通知不需要回复')
      ? { kind: 'no_reply', reason: '通知' } : { text: '收到' }
  })
  f.ingest('notice')
  await f.service.idle()
  const draft = f.draft()
  const path = 'dingtalk/drafts/' + draft.id + '/dismiss'
  const data = { profile, revision: draft.revision }
  await f.post(path, { ...data, reason: 'x'.repeat(501) }, 400)
  await f.post(path, { ...data, reason: '系统通知不需要回复' })
  await f.service.idle()
  expect(f.service.memories.listEntries('系统通知不需要回复')).toHaveLength(1)
  f.ingest('notice-again')
  await f.service.idle()
  expect(f.store.db.prepare("SELECT count(*) AS n FROM dt_draft WHERE state='no_reply'").get()?.n).toBe(1)
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('enforces profile-scoped release rules on live input, including new conversations, stop and drill', async () => {
  const f = await http()
  f.ingest('first')
  await f.service.idle()
  const policy = channel + 'release-policy'
  const global = { profile, globalEnabled: true, confirmed: true }
  const rule = (rule: string, confirmed = true) => ({ profile, id: dm.id, rule, confirmed })
  const inject = async (id: string, count: number) => {
    f.advance(1)
    f.ingest(id)
    await f.service.idle()
    expect(f.dws.send).toHaveBeenCalledTimes(count)
  }
  expect((await f.request('GET', channel + 'settings')).releasePolicy).toEqual({ globalEnabled: false, whitelist: [], blacklist: [] })
  await f.post('im/emergency-stop', {})
  await f.post(policy, global, 409)
  await f.post(policy, { profile, resume: true, confirmed: true })
  await f.post(policy, global, 403, { 'x-orchestrator-request': '1' })
  await f.post(policy, { ...global, confirmed: false }, 409)
  await f.post(policy, { ...global, profile: 'other' }, 409)
  await f.post(policy, rule('whitelist', false), 409)
  await f.post(policy, rule('whitelist'))
  await inject('explicit', 1)
  expect((await f.post(release, { profile, enabled: false })).releasePolicy).toEqual({ globalEnabled: false, whitelist: [], blacklist: [] })
  await inject('off', 1)
  await f.post(policy, global)
  await inject('inherited', 2)
  expect((await f.post(release, { profile, enabled: false })).releasePolicy).toEqual({ globalEnabled: true, whitelist: [], blacklist: [dm.id] })
  await inject('denied', 2)
  expect(f.draft().state).toBe('pending_review')
  await f.post(policy, rule('inherit', false), 409)
  expect((await f.post(policy, rule('whitelist'))).releasePolicy).toMatchObject({ whitelist: [dm.id], blacklist: [] })
  expect((await f.post(policy, rule('blacklist'))).releasePolicy).toMatchObject({ whitelist: [], blacklist: [dm.id] })
  f.advance(1)
  f.dws.listeners.get('all-direct')!.receive({ ...event('new', { at: f.time() }), conversation_id: 'new-room' })
  await f.service.idle()
  expect(f.dws.send).toHaveBeenCalledTimes(3)
  await f.post(policy, rule('whitelist'))
  await f.post('im/emergency-stop', {})
  await inject('stopped', 3)
  await f.post(policy, global, 409)
  await f.post(policy, { profile, resume: true, confirmed: true })
  await f.post('im/mode', { mode: 'drill' })
  await inject('drill', 3)
  await f.post(policy, { profile, resume: true, confirmed: true }, 409)
  await f.post('im/mode', { mode: 'normal' })
  await inject('still-paused', 3)
  await f.post(policy, { profile, resume: true, confirmed: true })
  await inject('resumed', 4)
})

it('defaults to account memory and preserves explicit legacy correction choices and one-off clues', async () => {
  const f = await http()
  f.ingest('instructions')
  await f.service.idle()
  const { id } = f.draft()
  const path = channel + 'drafts/' + id + '/'
  const correct = async (correctionFeedback: string, action?: string) => {
    const revision = f.draft().revision
    const result = await f.post(path + 'correct', { profile, revision, correctionFeedback, action })
    await f.service.idle()
    expect(f.draft().revision).toBe(revision + 1)
    return result
  }
  const before = f.service.memories.readSoul().sha256
  expect((await correct('Only this draft', 'once')).action).toBe('once')
  expect((await correct('Proposed rule', 'soul_proposal')).soulProposal.addedRule).toContain('Proposed rule')
  await f.post(path + 'clue', { profile, revision: f.draft().revision, ownerClue: 'One time' })
  await f.service.idle()
  expect(f.service.memories.listEntries()).toEqual([])
  expect((await correct('Use short lines')).action).toBe('memory')
  expect((await correct('Start with dates', 'auto')).action).toBe('memory')
  expect(f.service.memories.listEntries().map(row => row.text)).toEqual(['Start with dates', 'Use short lines'])
  expect(f.service.memories.readSoul().sha256).toEqual(before)
  expect(f.dws.send).not.toHaveBeenCalled()
})
