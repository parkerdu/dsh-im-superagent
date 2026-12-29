import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { MemoryCenter } from '../../src/brain/memory/center.ts'
import { createBrain } from '../../src/brain/orchestrator.ts'
import { organizeMemory } from '../../src/brain/memory/steward.ts'
import { AccountMemoryStore, MANAGED_MARKER, SoulWriteForbidden } from '../../src/brain/memory/store.ts'
import { ProjectionBlocked } from '../../src/brain/memory-port.ts'

const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex')

it('persists SOUL.md, MEMORY.md line ops, and memory/<topic>.md on disk with conflict protection and rollback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-account-mem-'))
  const open = () => new MemoryCenter(root, async () => { throw new Error('unexpected extraction') }, 'dingtalk')
  const center = open(), second = open()
  try {
    const soulText = '# 灵魂\n\n## 我是谁\n林清远的钉钉协作分身。\n\n## 工作方式\n- 结论先行。\n\n## 绝不越界\n- 绝不说「大概」或「尽量」。\n'
    const savedSoul = await center.saveSoul(soulText, 0)
    expect(savedSoul.revision).toBe(1)
    expect(readFileSync(join(root, 'SOUL.md'), 'utf8')).toContain('绝不说「大概」或「尽量」')
    expect(second.hardGuards()).toEqual(['绝不说「大概」或「尽量」。'])

    const added = await center.remember({
      text: '给星云科技陈明同步排期时先给结论再给风险清单',
      date: '2026-12-18',
      topic: 'people.md',
    }, 1)
    expect(added.revision).toBe(2)
    expect(readFileSync(join(root, 'MEMORY.md'), 'utf8')).toContain('- 2026-12-18 给星云科技陈明同步排期时先给结论再给风险清单 [→ people.md]')

    const replaced = await center.replaceEntry(added.entry.id, '给星云科技陈明发进展时末尾注明是否影响周五演示', 2)
    expect(replaced.revision).toBe(3)
    expect(second.listEntries('陈明')).toHaveLength(1)

    await center.writeTopic('people.md', '## 陈明（星云科技）\n- 看重交付确定性\n', 3)
    expect(readFileSync(join(root, 'memory', 'people.md'), 'utf8')).toContain('陈明（星云科技）')
    await expect(center.writeTopic('联系人.md', 'bad', 4)).rejects.toThrow('invalid_topic')
    await expect(center.writeTopic('../escape.md', 'bad', 4)).rejects.toThrow('invalid_topic')

    const race = await Promise.allSettled([
      center.remember({ text: '并发写入 A' }, 4),
      second.remember({ text: '并发写入 B' }, 4),
    ])
    expect(race.filter(item => item.status === 'fulfilled')).toHaveLength(1)

    const snapshots = center.listSnapshots()
    expect(readdirSync(join(root, '.snapshots'))).toHaveLength(5)
    const rev3 = snapshots.find(item => item.revision === 3)!
    await expect(center.rollback(rev3.id, 4)).rejects.toThrow('stale_revision')
    const rolled = await center.rollback(rev3.id, 5)
    expect(rolled.revision).toBe(6)
    expect(second.listTopics().map(item => item.file)).toEqual(['archive.md'])
    expect(existsSync(join(root, 'memory', 'people.md'))).toBe(false)

    await center.forgetEntry(replaced.entry.id, 6)
    expect(second.listEntries()).toEqual([])
    const archived = second.readTopic('archive').content.split('\n').filter(line => line.includes(replaced.entry.text))
    expect(archived).toHaveLength(1)
    expect(archived[0]).toMatch(/· moved \d{4}-\d{2}-\d{2}$/)
  } finally { center.close(); second.close(); rmSync(root, { recursive: true, force: true }) }
})

it('routes three-way corrections accurately, preserves entity names, and gates SOUL.md behind owner confirmation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-correct-'))
  const center = new MemoryCenter(root, async () => ({}), 'dingtalk')
  try {
    await center.saveSoul('# 灵魂\n\n## 我是谁\n协作分身\n\n## 工作方式\n- 简洁\n\n## 绝不越界\n- 禁止口头承诺折扣\n', 0)
    const soulBytesBefore = readFileSync(join(root, 'SOUL.md'))

    const onceRes = await center.submitCorrection({ draftId: 'd1', feedback: '这条改一下周三时间', action: 'once' })
    expect(onceRes).toEqual({ action: 'once', revision: 1 })
    expect(center.readAccount().revision).toBe(1)
    expect(readFileSync(join(root, 'SOUL.md'))).toEqual(soulBytesBefore)

    const memRes = await center.submitCorrection({
      draftId: 'd2',
      feedback: '给星云科技陈明同步排期时先给一句话结论，再列不超过3条风险',
      action: 'memory',
      topic: 'people.md',
      topicDetail: '陈明偏好先看结论与周五演示节点影响',
    })
    expect(memRes.action).toBe('memory')
    expect(memRes.revision).toBe(2)
    expect(memRes.entry?.text).toContain('星云科技陈明')
    expect(memRes.entry?.text).not.toContain('对方')
    expect(readFileSync(join(root, 'memory', 'people.md'), 'utf8')).toContain('陈明偏好先看结论')

    const soulBeforeSha = sha(readFileSync(join(root, 'SOUL.md')))
    const propRes = await center.submitCorrection({
      draftId: 'd3',
      feedback: '绝不说「大概」两个字',
      action: 'soul_proposal',
    })
    expect(propRes.action).toBe('soul_proposal')
    expect(propRes.soulProposal?.addedRule).toBe('绝不说「大概」两个字')
    expect(sha(readFileSync(join(root, 'SOUL.md')))).toBe(soulBeforeSha)
    expect(center.readAccount().revision).toBe(2)

    const confirmed = await center.confirmSoulProposal(propRes.soulProposal!.proposalId, 2)
    expect(confirmed.revision).toBe(3)
    expect(sha(readFileSync(join(root, 'SOUL.md')))).not.toBe(soulBeforeSha)
    expect(center.hardGuards()).toContain('绝不说「大概」两个字')
  } finally { center.close(); rmSync(root, { recursive: true, force: true }) }
})

it('blocks background organization from modifying SOUL.md and preserves unmanaged external files byte-for-byte', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-steward-'))
  const center = new MemoryCenter(root, async () => ({}), 'dingtalk')
  try {
    await center.saveSoul('# 灵魂\n\n## 我是谁\n林清远分身\n\n## 绝不越界\n- 禁止编造链接\n', 0)
    const soulSha = sha(readFileSync(join(root, 'SOUL.md')))
    await center.writeTopic('people.md', '## 陈明\n- 看重排期   \r\n- 看重排期\r\n\r\n\r\n- 先给结论\n', 1)
    await center.remember({ text: '周四前汇总阻塞项', date: '2026-12-18' }, 2)
    // Duplicate line directly via store to exercise deduplication
    const store = new AccountMemoryStore(root)
    try {
      await store.commit('owner', 3, 'seed duplicate', draft => {
        draft.memoryMd = '# 长期记忆\n\n- 2026-12-18 周四前汇总阻塞项\n- 2026-12-14 周四前汇总阻塞项\n'
      })
      await expect(store.commit('steward', 4, 'illegal soul edit', draft => {
        draft.soul = '# hacked'
      })).rejects.toBeInstanceOf(SoulWriteForbidden)
    } finally { store.close() }

    const externalPath = join(root, 'memory', 'external-raw.txt')
    const externalBytes = Buffer.from('external unmanaged\r\n\0bytes-preserved')
    writeFileSync(externalPath, externalBytes)

    const organized = await center.organize(4)
    expect(organized.stats.deduplicatedEntries).toBe(1)
    expect(sha(readFileSync(join(root, 'SOUL.md')))).toBe(soulSha)
    expect(center.listEntries()).toHaveLength(1)
    expect(readFileSync(join(root, 'memory', 'people.md'), 'utf8')).not.toContain('\r')
    expect(readFileSync(externalPath)).toEqual(externalBytes)

    // Foreign unmanaged file at a managed target path must throw ProjectionBlocked and keep exact bytes
    const foreignPath = join(root, 'memory', 'projects.md')
    const foreignBytes = Buffer.from('user manual file\r\n\0keep-intact')
    writeFileSync(foreignPath, foreignBytes)
    await expect(center.writeTopic('projects.md', '## 启明星\n- test\n', 5)).rejects.toBeInstanceOf(ProjectionBlocked)
    expect(readFileSync(foreignPath)).toEqual(foreignBytes)
    expect(center.readAccount().revision).toBe(5)

    // Pure organizer rejects invalid topic path traversal
    await expect(organizeMemory({ memoryMd: '', topics: { '../SOUL.md': 'x' } })).rejects.toThrow('invalid_topic')
  } finally { center.close(); rmSync(root, { recursive: true, force: true }) }
})

it('migrates synthetic M0+M1 legacy directories losslessly with cold backup and rolls back with identical SHA-256', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-migrate-'))
  try {
    // Construct synthetic M0 + M1 legacy tree + unmanaged external file
    const ws = join(root, 'memory-workspace')
    mkdirSync(join(ws, 'notes', 'rules'), { recursive: true })
    mkdirSync(join(root, 'notes', 'acct', 'conv1'), { recursive: true })
    mkdirSync(join(root, 'memory'), { recursive: true })

    const filesBefore: Record<string, string> = {
      'memory-workspace/MEMORY.md': `${MANAGED_MARKER}\n- 2026-12-10 每周四同步阻塞项\n`,
      'memory-workspace/notes/style.md': `${MANAGED_MARKER}\n结论先行，简短直接\n`,
      'memory-workspace/notes/people.md': `${MANAGED_MARKER}\n## 陈明\n- 看重演示节点\n`,
      'memory-workspace/notes/knowledge.md': `${MANAGED_MARKER}\n## 启明星 V2.4\n- 周五冻结\n`,
      'memory-workspace/notes/rules/dm-reply.md': `${MANAGED_MARKER}\n## 禁用词\n\n禁止说「大概」\n\n{"id":"r1","checks":["prohibition"],"enabled":true}\n`,
      'memory.md': `${MANAGED_MARKER}\n# Writing preferences\n- 旧偏好好用短句\n`,
      'notes/acct/conv1/2026-12-01.md': `${MANAGED_MARKER}\n历史纪要\n`,
    }
    const digestsBefore = new Map<string, string>()
    for (const [rel, body] of Object.entries(filesBefore)) {
      writeFileSync(join(root, rel), body, 'utf8')
      digestsBefore.set(rel, sha(readFileSync(join(root, rel))))
    }
    const db = new DatabaseSync(join(root, '.ledger.sqlite'))
    db.exec(`
      CREATE TABLE entry (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO entry VALUES ('k1', '{"file":"memory","key":"tone","text":"优先给结论再给细节","at":1765929600000}');
      INSERT INTO entry VALUES ('k2', '{"file":"people","key":"linxia","text":"林夏负责架构压测","at":1765929600000}');
    `)
    db.close()

    const unmanaged = join(root, 'memory', 'my-private-raw.md')
    const unmanagedBytes = Buffer.from('external untouched\r\n\0raw')
    writeFileSync(unmanaged, unmanagedBytes)

    const center = new MemoryCenter(root, async () => ({}), 'dingtalk')
    try {
      const report = await center.migrate()
      expect(report.migrated).toBe(true)
      expect(report.backupDir).toMatch(/^\.legacy-backup-/)
      expect(existsSync(join(root, report.backupDir!, 'manifest.sha256'))).toBe(true)
      expect(readFileSync(join(root, 'SOUL.md'), 'utf8')).toContain('禁止说「大概」')
      expect(readFileSync(join(root, 'SOUL.md'), 'utf8')).toContain('结论先行')
      expect(center.listEntries().map(e => e.text)).toEqual(expect.arrayContaining(['每周四同步阻塞项', '优先给结论再给细节']))
      expect(readFileSync(join(root, 'memory', 'people.md'), 'utf8')).toContain('林夏负责架构压测')
      expect(readFileSync(join(root, 'memory', 'projects.md'), 'utf8')).toContain('启明星 V2.4')
      expect(readFileSync(join(root, 'memory', 'workflows.md'), 'utf8')).toContain('禁止说「大概」')
      expect(readFileSync(unmanaged)).toEqual(unmanagedBytes)

      // Idempotent second call
      expect((await center.migrate()).migrated).toBe(false)

      // Rollback restores every legacy managed file byte-for-byte
      const rolled = center.rollbackMigration()
      expect(rolled.restored).toBeGreaterThanOrEqual(Object.keys(filesBefore).length)
      for (const [rel, expectedSha] of digestsBefore) {
        expect(sha(readFileSync(join(root, rel))), rel).toBe(expectedSha)
      }
      expect(readFileSync(unmanaged)).toEqual(unmanagedBytes)
    } finally { center.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('preserves all legacy files intact and skips receipt when migration hits a foreign file conflict (ProjectionBlocked)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-migrate-conflict-'))
  try {
    mkdirSync(join(root, 'memory-workspace', 'notes'), { recursive: true })
    mkdirSync(join(root, 'memory'), { recursive: true })
    const wsMem = join(root, 'memory-workspace', 'MEMORY.md')
    const wsPeople = join(root, 'memory-workspace', 'notes', 'people.md')
    const legacyMem = join(root, 'memory.md')
    const wsMemBody = `${MANAGED_MARKER}\n- 2026-12-10 必须保留的旧记忆\n`
    const wsPeopleBody = `${MANAGED_MARKER}\n## 陈明\n- 偏好明确节点\n`
    const legacyMemBody = `${MANAGED_MARKER}\n# Writing preferences\n- 旧偏好好用短句\n`
    writeFileSync(wsMem, wsMemBody)
    writeFileSync(wsPeople, wsPeopleBody)
    writeFileSync(legacyMem, legacyMemBody)

    // Unmanaged foreign file at target memory/people.md causes store.commit('migration') to throw ProjectionBlocked
    const foreignTarget = join(root, 'memory', 'people.md')
    const foreignBytes = Buffer.from('operator unmanaged people file\r\n\0keep-intact')
    writeFileSync(foreignTarget, foreignBytes)

    const center = new MemoryCenter(root, async () => ({}), 'dingtalk')
    try {
      await expect(center.migrate()).rejects.toBeInstanceOf(ProjectionBlocked)
      expect(existsSync(join(root, '.migrated-v2.json'))).toBe(false)
      expect(readFileSync(wsMem, 'utf8')).toBe(wsMemBody)
      expect(readFileSync(wsPeople, 'utf8')).toBe(wsPeopleBody)
      expect(readFileSync(legacyMem, 'utf8')).toBe(legacyMemBody)
      expect(readFileSync(foreignTarget)).toEqual(foreignBytes)
      expect(center.readAccount().revision).toBe(0)
      expect(readdirSync(root).some(name => name.startsWith('.legacy-backup-'))).toBe(true)
    } finally { center.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('auto-migrates legacy data idempotently on recover() startup before any account write', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-recover-migrate-'))
  try {
    mkdirSync(join(root, 'memory-workspace'), { recursive: true })
    writeFileSync(join(root, 'memory-workspace', 'MEMORY.md'), `${MANAGED_MARKER}\n- 2026-12-11 启动自动迁移记忆\n`)
    const center = new MemoryCenter(root, async () => ({}), 'dingtalk')
    try {
      expect(center.exists()).toBe(true)
      await center.recover(new AbortController().signal)
      expect(existsSync(join(root, '.migrated-v2.json'))).toBe(true)
      expect(center.listEntries().map(e => e.text)).toContain('启动自动迁移记忆')
      expect(readdirSync(root).some(name => name.startsWith('.legacy-backup-'))).toBe(true)
    } finally { center.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('redacts local paths including macOS spaces, ~/, and file:// without swallowing surrounding prose or URLs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-compose-'))
  const center = new MemoryCenter(root, async () => ({}), 'dingtalk')
  try {
    const macPath = '/Users/fixture/Library/Application Support/orca/Private Folder/secret.md'
    const mixed = '排查 /Users/demo/secret.key 和 ~/.dsh/x 以及 file:///a 参考 https://safe.example.test/doc'
    await center.saveSoul(`# 灵魂\n\n## 工作方式\n- 查看 "${macPath}" 后回答\n`, 0)
    await center.remember({ text: mixed, topic: 'projects.md' }, 1)
    await center.writeTopic('projects.md', '## 启明星语音转写 V2.4\n- 本周五 18:00 演示环境冻结\n', 2)

    // Verify distillMemoryLine (via correction) also preserves connectors and URLs without swallowing prose
    const routed = await center.submitCorrection({ draftId: 'd-path', feedback: mixed, action: 'memory' })
    expect(routed.entry?.text).toBe('排查 [path] 和 [path] 以及 [path] 参考 https://safe.example.test/doc')

    const composed = center.previewInjection({ conversationTitle: '林夏', recentText: '启明星语音转写这周五怎么安排？' })
    expect(composed.xml).toMatch(/<soul revision="4">[\s\S]*<memory count="2">[\s\S]*<memory-topics>[\s\S]*projects\.md[\s\S]*<available-skills>/)
    expect(composed.xml).toContain('排查 [path] 和 [path] 以及 [path] 参考 https://safe.example.test/doc')
    expect(composed.xml).toContain('查看 &quot;[path]&quot; 后回答')
    expect(composed.xml).not.toMatch(/fixture|Private Folder|secret\.md|secret\.key|~\/\.dsh|file:\/\//)
    expect(composed.matchedTopics).toEqual([])
    expect(composed.xml).not.toMatch(/topic-excerpt|演示环境冻结/)
    expect(composed.sources).toEqual(['SOUL.md', 'MEMORY.md'])
  } finally { center.close(); rmSync(root, { recursive: true, force: true }) }
})

it('routes edited/observation background extractions 100% into single-track Orca MEMORY.md and memory/people.md without touching SOUL.md or legacy ledger', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-single-track-'))
  const capturedDraftInputs: Record<string, unknown>[] = []
  const brain = createBrain(root, async (task, input) => {
    if (task === 'draft') {
      capturedDraftInputs.push(input as Record<string, unknown>)
      return { text: '好的，已收到。' }
    }
    if (task === 'edited') {
      return { entries: [{ file: 'memory', key: 'style', text: '给客户发确认消息时末尾加上「如有问题随时联系」' }] }
    }
    return {
      entries: [
        { file: 'memory', key: 'ignored-obs', text: '观察任务不允许改写长期偏好' },
        { file: 'people', key: 'role', text: '林夏负责启明星项目压测验收' },
        { file: 'notes', key: 'schedule', text: '本周五 18:00 演示环境冻结' },
      ],
    }
  }, 'dingtalk', true)
  try {
    await brain.memory.saveSoul('# 灵魂\n\n## 我是谁\n林清远的钉钉协作分身。\n\n## 绝不越界\n- 禁止口头承诺折扣。\n', 0)
    const soulBytesBefore = readFileSync(join(root, 'SOUL.md'))

    await brain.memory.apply('job-obs-1', {
      kind: 'observation',
      account: 'corp:me',
      conversation: 'conv-linxia',
      participants: ['D-linxia'],
      peerInfo: { id: 'D-linxia', name: '林夏', kind: 'dm' },
      conversationContext: [],
      sourceId: 'msg-obs-1',
      sourceAt: Date.parse('2026-12-18T10:00:00Z'),
      revision: 1,
    }, new AbortController().signal)

    await brain.memory.apply('job-edit-1', {
      kind: 'edited',
      account: 'corp:me',
      conversation: 'conv-linxia',
      participants: ['D-linxia'],
      peerInfo: { id: 'D-linxia', name: '林夏', kind: 'dm' },
      conversationContext: [],
      sourceId: 'msg-edit-1',
      sourceAt: Date.parse('2026-12-18T11:00:00Z'),
      revision: 1,
      originalDraft: '好的收到',
      editedText: '好的收到，如有问题随时联系。',
    }, new AbortController().signal)

    // SOUL.md must remain byte-for-byte identical
    expect(readFileSync(join(root, 'SOUL.md'))).toEqual(soulBytesBefore)
    // New single-track Orca files hold extracted facts/preferences
    expect(readFileSync(join(root, 'MEMORY.md'), 'utf8')).toContain('如有问题随时联系')
    expect(readFileSync(join(root, 'MEMORY.md'), 'utf8')).not.toContain('观察任务不允许改写长期偏好')
    expect(readFileSync(join(root, 'memory', 'people.md'), 'utf8')).toContain('林夏负责启明星项目压测验收')
    expect(readFileSync(join(root, 'memory', 'journal.md'), 'utf8')).toContain('本周五 18:00 演示环境冻结')
    // Zero legacy root files (people.md / memory.md) or legacy entry table rows
    expect(existsSync(join(root, 'people.md'))).toBe(false)
    expect(existsSync(join(root, 'notes'))).toBe(false)
    expect(existsSync(join(root, '.ledger.sqlite'))).toBe(false)

    // Orchestrator reads ONLY PromptComposer XML, with ZERO legacy `memory` snapshot field
    const res = await brain.submitInbound({
      id: 'draft-single-track-1',
      scope: { account: 'corp:me', conversation: 'conv-linxia', participants: ['D-linxia'] },
      conversationTitle: '林夏',
      source: { id: 'm1', at: Date.now(), sender: '林夏', senderId: 'D-linxia', text: '启明星项目压测什么时候冻结？', own: false },
      context: [],
    }, new AbortController().signal)
    expect(res.kind).toBe('reply')
    expect(capturedDraftInputs[0]).not.toHaveProperty('memory')
    expect(String(capturedDraftInputs[0]?.injection)).toContain('如有问题随时联系')
    expect(String(capturedDraftInputs[0]?.injection)).not.toContain('林夏负责启明星项目压测验收')
    if (res.kind === 'reply') {
      expect(res.sources).toEqual(['SOUL.md', 'MEMORY.md'])
      expect(res.sources).not.toContain('memory.md')
      expect(res.sources).not.toContain('people.md')
    }
  } finally { brain.memory.close(); rmSync(root, { recursive: true, force: true }) }
})
