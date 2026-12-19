import { mkdtempSync, existsSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { MemoryCenter } from '../../src/brain/memory/center.ts'
import { AccountMemoryStore, MANAGED_MARKER } from '../../src/brain/memory/store.ts'
import type { MemoryInput } from '../../src/brain/memory-port.ts'
import { account, dm, event, fixture, group } from '../fixtures/dingtalk.ts'
import { feishu, startRuntime } from '../fixtures/host.ts'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
function open() {
  const root = mkdtempSync(join(tmpdir(), 'orca-memory-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const connect = () => {
    const center = new MemoryCenter(root, async () => { throw new Error('unexpected model call') }, 'dingtalk')
    cleanup.push(() => center.close())
    return center
  }
  return { root, center: connect(), connect }
}

it('imports missing files, existing committed jobs and skill references once and cold-preserves the database bytes', async () => {
  const { root, center, connect } = open()
  const path = join(root, '.ledger.sqlite')
  const db = new DatabaseSync(path)
  const state = { revision: 8, soul: '# 灵魂\n- 旧版', memoryMd: '- 2026-12-10 汇总周报\n', topics: { 'people.md': '## 杜\n- 负责人' } }
  db.exec(`CREATE TABLE account_snapshots(id,revision,actor,summary,at,state);
    CREATE TABLE skill_refs(id,channel,value);
    CREATE TABLE account_jobs(id,account,conversation,source_id,revision);
    INSERT INTO account_jobs VALUES ('seen','profile','room','one',8);
    INSERT INTO skill_refs VALUES ('local','dingtalk','{"id":"local","enabled":true,"sourcePath":"/missing/SKILL.md"}')`)
  db.prepare("INSERT INTO account_snapshots VALUES ('snap',8,'owner','saved',1,?)").run(JSON.stringify(state))
  db.close()
  const bytes = readFileSync(path)
  const preserved = MANAGED_MARKER + '\n# 灵魂\n- 现有文件\n'
  writeFileSync(join(root, 'SOUL.md'), preserved)
  await Promise.all([center, connect()].map(c => c.recover(new AbortController().signal)))
  expect(readFileSync(join(root, 'SOUL.md'), 'utf8')).toBe(preserved)
  expect(center.listEntries()[0]?.text).toBe('汇总周报')
  expect(center.readTopic('people').content).toBe(state.topics['people.md'])
  expect(center.version('seen')).toBe(8)
  expect(center.readAccount().revision).toBe(8)
  expect(existsSync(path)).toBe(false)
  const backups = readdirSync(root).filter(name => name.startsWith('.legacy-backup-'))
  expect(backups).toHaveLength(1)
  expect(readFileSync(join(root, backups[0]!, '.ledger.sqlite'))).toEqual(bytes)
  expect(connect().skills.list()).toMatchObject([{ id: 'local', enabled: true }])
  expect(JSON.parse(readFileSync(join(root, 'skills-enabled.json'), 'utf8'))).toHaveLength(1)
  await center.action({ action: 'remember', fact: '新增' })
  expect(connect().readAccount().revision).toBe(9)
})

it('merges concurrent additions, headings and duplicates, archives replacements and rejects traversal and links', async () => {
  const { root, center, connect } = open()
  const facts = Array.from({ length: 12 }, (_, i) => '计划-' + i)
  await Promise.all([...facts, facts[0]!].map(fact => connect().action({ action: 'remember', fact })))
  expect(center.listEntries().map(item => item.text).sort()).toEqual([...facts].sort())
  await Promise.all(['甲', '乙', '甲'].map((heading, i) => connect().action({
    action: 'upsert_topic', topic: 'projects', heading, text: '详情' + i,
  })))
  const content = center.readTopic('projects').content
  expect(content.match(/## 甲/g)).toHaveLength(1)
  for (const text of ['详情0', '详情1', '详情2']) expect(content).toContain(text)
  await center.action({ action: 'replace', fact: '计划-1', replacement: '方案' })
  await center.action({ action: 'forget', fact: '方案' })
  expect(center.listEntries('计划-1')).toHaveLength(0)
  const archive = center.readTopic('archive').content
  expect(archive.match(/· moved \d{4}-\d\d-\d\d/g)).toHaveLength(4)
  expect(await center.action({ action: 'search', query: '方案' })).toMatchObject({ matches: [{ file: 'archive.md' }] })
  expect(existsSync(join(root, '.ledger.sqlite'))).toBe(false)
  symlinkSync(join(root, 'MEMORY.md'), join(root, 'memory', 'link.md'))
  for (const topic of ['../SOUL.md', '/tmp/note', 'link', 'x/y', 'file.md\0']) {
    await expect(center.action({ action: 'read_topic', topic })).rejects.toThrow()
  }
  await expect(center.action({ action: 'upsert_topic', topic: 'link', heading: '甲', text: 'x' })).rejects.toThrow()
})

it('keeps full core text under a tiny prompt budget, discloses only headings and archives old persona clauses', async () => {
  const { center } = open()
  const soul = '# 灵魂\n## 工作方式\n- ' + 'a'.repeat(2400) + '末尾\n## 绝不越界\n- 禁止报价\n'
  await center.saveSoul(soul)
  await center.action({ action: 'remember', fact: 'b'.repeat(3100) + '最终约定' })
  await center.action({ action: 'upsert_topic', topic: 'people', heading: '周工', text: '绝不预载的细节' })
  for (const rule of ['语气：正式', '语气：自然', '语气：自然']) {
    await center.action({ action: 'update_soul', rule, rationale: '主人的沟通习惯' })
  }
  const { xml } = center.composePrompt({ tokenBudget: 10, recentText: '周工' })
  expect(xml).toContain('a'.repeat(2400) + '末尾')
  expect(xml).toContain('b'.repeat(3100) + '最终约定')
  expect(xml).toContain('<memory-topics>')
  expect(xml).toContain('people.md')
  expect(xml).toContain('archive.md')
  expect(xml).not.toMatch(/绝不预载的细节|语气：正式|topic-excerpt/)
  expect(xml.match(/语气：自然/g)).toHaveLength(1)
  expect(center.readTopic('archive').content).toContain('语气：正式 · moved')
  expect(center.hardGuards()).toEqual(['禁止报价'])
})

it('keeps AI style rules out of adjacent protected sections and deduplicates full replacements', async () => {
  const { center } = open()
  const base = '## 工作方式\n## 绝不越界\n- 禁止报价\n'
  await center.saveSoul(base)
  const update = (rule: string) => center.action({ action: 'update_soul', rule, rationale: '表达习惯' })
  await update('简洁')
  expect(center.hardGuards()).toEqual(['禁止报价'])
  await update(base.replace('## 绝不越界', '- 结论先行\n- 先给结论\n## 绝不越界'))
  expect(center.readAccount().soul.principles).toEqual(['结论先行'])
  await expect(update('## 工作方式\n- 简洁')).rejects.toThrow('protected_guards')
  expect(center.hardGuards()).toEqual(['禁止报价'])
})

it('bounds both files on write, compacts explicit conflicts on a timer, and stops cleanly', async () => {
  const { root, center } = open()
  const store = new AccountMemoryStore(root)
  await store.commit('owner', 0, 'seed', draft => {
    draft.memoryMd = Array.from({ length: 81 }, (_, i) => '- 2026-12-19 条目' + i + 'x'.repeat(180)).join('\n')
    draft.soul = '## 工作方式\n' + Array.from({ length: 70 }, (_, i) => '- 原则' + i + 'y'.repeat(100)).join('\n')
  })
  const state = store.readAccount()
  expect(Buffer.byteLength(state.soul)).toBeLessThanOrEqual(6144)
  expect(Buffer.byteLength(state.memoryMd)).toBeLessThanOrEqual(10240)
  expect(center.listEntries().length).toBeLessThanOrEqual(60)
  expect(center.readTopic('archive').content).toMatch(/条目80.*moved[\s\S]*原则69/)
  await center.remember({ text: '项目负责人：旧' })
  await center.remember({ text: '项目负责人：新' })
  await center.remember({ text: '结论先行。' })
  await center.remember({ text: '先给结论' })
  const report = vi.fn()
  center.startMaintenance(report, 30)
  await vi.waitFor(() => expect(center.steward().runs).toBeGreaterThan(0))
  await center.stopMaintenance()
  expect(report).not.toHaveBeenCalled()
  expect(center.listEntries('项目负责人').map(item => item.text)).toEqual(['项目负责人：新'])
  expect(center.readTopic('archive').content).toContain('项目负责人：旧')
  expect(center.readAccount().lastMaintenance).toBeGreaterThan(0)
  store.close()
})

it('shares native memory operations across the main Session and ticket worker without exposing host paths', async () => {
  const host = await startRuntime()
  cleanup.push(host.stop)
  const { sessionId } = await host.acceptedTicket(feishu('memory', '@bot 修一下回归'))
  await host.runTool(sessionId, 'im_memory', { action: 'remember', fact: '上线时核对 /Users/demo/private.key' })
  const result = await host.runTool(host.runtime.masterId, 'im_memory', { action: 'search', query: '上线' })
  expect(result).toMatchObject({ matches: [{ file: 'MEMORY.md', text: expect.stringContaining('[path]') }] })
  expect(JSON.stringify(result)).not.toContain('/Users/')
})

it('learns approved, edited, workbench and unquoted native sends once and closes only the matching draft', async () => {
  const samples: MemoryInput[] = []
  const f = await fixture(async (kind, data) => {
    if (kind === 'draft') return { text: '原始草稿' }
    if (kind === 'self_sent' || kind === 'edited') samples.push(data as MemoryInput)
    return { entries: [] }
  })
  cleanup.push(f.close)
  const profile = account.profile
  for (const id of ['approved', 'approved-again', 'edited', 'manual', 'native']) {
    f.advance(20)
    f.ingest(id)
    await f.service.idle()
    const draft = f.draft()
    const input = { profile, revision: draft.revision }
    if (id.startsWith('approved')) await f.send(draft.id, input)
    else if (id === 'edited') await f.send(draft.id, { ...input, text: '我改好了' })
    else if (id === 'manual') {
      const grant = f.service.approve(draft.id, 'draft', input, f.auth).grant
      await f.manual(dm.id, { profile, clientMsgId: 'manual-123', text: '工作台手发' })
      expect(() => f.service.send(draft.id, input, f.auth, grant)).toThrow('conflict')
    } else {
      f.ingest('other-group', { target: group })
      await f.service.idle()
      const receive = f.dws.listeners.get('all-direct')!.receive
      const own = event('personal', { at: f.time(), own: true, text: '原生端回复' })
      receive({ ...own, sender_open_dingtalk_id: dm.peerId, isSelf: true })
      expect(f.draft().state).toBe('pending_review')
      receive(own)
      receive(own)
      expect(f.draft(group.id).state).toBe('pending_review')
    }
    await f.service.idle()
    expect(f.service.replies().find(item => item.id === draft.id)?.state).toBe(
      ['manual', 'native'].includes(id) ? 'replied_externally' : 'sent')
  }
  expect(f.service.memories.readTopic('journal').content.match(/已认可的回复风格/g)).toHaveLength(1)
  expect(samples.map(item => [item.kind, item.originalDraft, item.editedText])).toEqual([
    ['edited', '原始草稿', '我改好了'], ['self_sent', '原始草稿', '工作台手发'], ['self_sent', '原始草稿', '原生端回复'],
  ])
  expect(f.dws.send).toHaveBeenCalledTimes(4)
})

it.each([
  { mode: 'quoted', replyTo: 'older', expected: 'older' },
  { mode: 'unquoted', replyTo: undefined, expected: 'nearest' },
])('matches a delayed $mode self reply against source time even when drafts completed later', async ({ replyTo, expected }) => {
  const samples: MemoryInput[] = []
  const original = (id: string) => '完整原稿 ' + id + '\n第二行保留'
  const f = await fixture(async (kind, input) => {
    if (kind === 'draft') return { text: original((input as { source: { id: string } }).source.id) }
    if (kind === 'self_sent') samples.push(input as MemoryInput)
    return { entries: [] }
  })
  cleanup.push(f.close)
  const sentAt = f.time() - 2000
  // Simulate a delayed sync. Ingestion and completion order differ from DingTalk source order.
  for (const [id, offset] of [['nearest', -1000], ['older', -2000], ['future', 1000]] as const) {
    f.ingest(id, { at: sentAt + offset })
    await f.service.idle()
    f.advance(10)
  }
  const drafts = f.service.replies()
  expect(drafts).toHaveLength(3)
  expect(drafts.every(draft => draft.at > sentAt && ['pending_review', 'stale_pending'].includes(draft.state))).toBe(true)
  f.dws.listeners.get('all-direct')!.receive({
    ...event('delayed-self', { own: true, at: sentAt, text: '用户亲自回复' }), replyTo,
  })
  await f.service.idle()
  const closed = f.service.replies().filter(draft => draft.state === 'replied_externally')
  expect(closed.map(draft => draft.replyTo)).toEqual([expected])
  expect(samples).toMatchObject([{
    sourceId: expected, sentId: 'delayed-self', originalDraft: original(expected), editedText: '用户亲自回复',
  }])
  expect(f.dws.send).not.toHaveBeenCalled()
})
