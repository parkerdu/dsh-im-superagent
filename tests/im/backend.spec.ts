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
import { OutboundGate } from '../../src/im-core/outbound-gate.ts'
import { account, approvalDigest, dm, event, fixture, historical, panelSecret, testPanel } from '../fixtures/dingtalk.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const profile = account.profile
async function http(generate?: Parameters<typeof fixture>[0]) {
  const f = await fixture(generate)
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
  const request = async (method: string, route: string, body?: object, status = 200) => {
    const res = await fetch(origin + '/orchestrator/api/' + route, { method, headers, body: JSON.stringify(body) })
    const data = await res.json()
    expect(res.status, method + ' ' + route).toBe(status)
    if (route.endsWith('/unlock')) {
      expect(res.headers.get('set-cookie')).toContain('Path=/orchestrator/api/im/')
      headers.cookie = res.headers.get('set-cookie')!.split(';')[0]!
      headers['x-im-panel-proof'] = data.proof
    }
    return data
  }
  const post = (route: string, body: object, status?: number) => request('POST', route, body, status)
  return { ...f, request, post, path }
}
const channel = 'im/dingtalk/'
const release = channel + 'conversations/' + dm.id + '/auto-release'
const unlock = channel + 'panel/unlock'
it('gates real HTTP, rechecks changed content, and admits only new live drafts until emergency revocation', async () => {
  const f = await http(async (task, input) => task === 'draft' ? { text: (input as { source: { text: string } }).source.text } : { entries: [] })
  f.ingest('prior')
  await f.service.idle()
  const previous = f.draft()
  const allow = { profile, enabled: true, confirmed: true }
  await f.post(release, allow, 403)
  await f.post(unlock, { secret: panelSecret })
  await f.post(release, { ...allow, confirmed: false }, 409)
  await f.post(release, allow)
  expect(await f.request('GET', 'im/status')).toMatchObject({ mode: 'normal', activeReleases: 1, brain: { ready: true } })
  const approval = channel + 'drafts/' + previous.id + '/approval'
  const input = { profile, revision: previous.revision }
  const { grant } = await f.post(approval, input)
  await f.post(approval.replace('approval','send'), { ...input, grant, text: '[made up](https://untrusted.test)' }, 409)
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
  const gate = new OutboundGate(() => 'normal', Date.now, undefined, () => true, 0)
  expect(gate.verifyContent('ok', [])).toEqual({ ok: false, issues: ['policy_unavailable'] })
})

it('keeps the local skill reference writable only as metadata and discloses the body on request', async () => {
  let id = ''
  const prompts: string[] = []
  const f = await http(async (task, input) => {
    if (task !== 'draft') return { entries: [] }
    prompts.push(JSON.stringify(input))
    return prompts.length === 1 ? { read_skill: id } : { text: 'Reviewed' }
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
  expect(prompts[1]).toContain('Private instructions')
  expect(f.draft().invokedSkills).toEqual([id])
  const item = skills + '/' + id
  await f.request('PATCH', item, { enabled: false })
  expect(() => f.service.memories.skills.readSkill(id)).toThrow('unavailable_skill')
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

it('routes corrections through the canonical endpoint, redrafts immediately, and honors native replies', async () => {
  const f = await http(async (kind, data) => kind === 'draft'
    ? { text: (data as { correctionFeedback?: string }).correctionFeedback ?? 'Draft' } : { entries: [] })
  f.ingest('source')
  await f.service.idle()
  const { id, revision } = f.draft()
  const res = await f.post(channel + 'drafts/' + id + '/correct', { profile, revision, correctionFeedback: '以后回复Alice时必须先查来源' })
  expect(res.route).toBe('rule')
  await f.service.idle()
  expect(f.draft()).toMatchObject({ revision: 2, state: 'pending_review' })
  const rules = await f.request('GET', 'memory/rules?scope=dingtalk:default')
  expect(rules.rules[0].text).not.toContain('Alice')
  f.dws.listeners.get('all-direct')!.receive({ ...event('native', { own: true, at: f.time() }), replyTo: 'source' })
  expect(f.service.pending().count).toBe(0)
  expect((await f.request('GET', channel + 'replies')).items[0].state).toBe('replied_externally')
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
  await f.post(unlock, { secret: panelSecret })
  await f.post(release, { profile, confirmed: true, enabled: true })
  f.ingest('delayed')
  await started.promise
  await f.post('im/emergency-stop', {})
  resume.resolve()
  await f.service.idle()
  expect(f.dws.send).not.toHaveBeenCalled()
  expect(f.service.messages(dm.id, profile).drafts.find(d => d.replyTo === 'delayed')?.state).toBe('pending_review')
})

it('protects versioned memory routes and separates the same conversation across profiles', async () => {
  const f = await http()
  const scope = 'conv:fixture'
  const note = (baseRevision: number, content: string, status = 200) =>
    f.request('PUT', 'memory/notes/style.md', { scope, content, baseRevision }, status)
  await note(0, 'Concise')
  await note(0, 'Stale', 409)
  await f.post('memory/organize', { scope, baseRevision: 1 })
  const snapshots = await f.request('GET', 'memory/snapshots?scope=' + scope)
  expect(snapshots.items.map((item: { revision: number }) => item.revision)).toEqual([2, 1])
  const rollback = { scope, snapshotId: snapshots.items[1].id, baseRevision: 2 }
  await f.post('memory/rollback', rollback)
  const preview = () => f.request('GET', 'memory/preview-injection?scope=' + scope)
  expect((await preview()).notes).toBe('Concise')
  f.dws.current = { ...account, profile: 'other:operator' }
  f.service.refresh()
  await vi.waitFor(() => expect(f.service.status().account?.profile).toBe('other:operator'), { interval: 5 })
  expect((await preview()).notes).toBe('')
  await f.post('memory/rollback', { ...rollback, baseRevision: 0 }, 409)
})
