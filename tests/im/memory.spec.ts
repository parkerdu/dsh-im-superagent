import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { MemoryCenter } from '../../src/brain/memory/center.ts'
import { organize } from '../../src/brain/memory/steward.ts'
import { ProjectionBlocked } from '../../src/brain/memory-port.ts'

it('preserves checks and foreign bytes, serializes conflicting writes and rolls a scoped snapshot forward', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-center-'))
  const open = () => new MemoryCenter(root, async () => { throw new Error('unexpected extraction') }, 'example')
  const center = open(), second = open()
  const scope = 'shared'
  const correction = (feedback: string) => center.submitCorrection({ scope, draftId: 'draft', feedback })
  try {
    expect(await correction('日期应是星期三')).toEqual({ route: 'case_only', revision: 0 })
    expect(await correction('排查经验：核对日志')).toMatchObject({ route: 'knowledge', revision: 1 })
    const result = await correction('以后必须先查来源，禁止超过3行')
    expect(result).toMatchObject({ route: 'rule', revision: 2 })
    const before = (await center.listRules(scope))[0]!
    expect(before.checks).toEqual(['3行','prohibition','required','source_url','verify'])
    const fork = await center.rule(scope, 2, { text: '不用检查', checks: [] }, result.ruleId)
    expect(fork.rule.id).not.toBe(before.id)
    expect(await second.listRules(scope)).toEqual([before, fork.rule])
    const rulePath = join(root, 'memory-workspace/notes/rules/dm-reply.md')
    const bytes = readFileSync(rulePath)
    await center.organize(scope, 3)
    expect(readFileSync(rulePath)).toEqual(bytes)
    await expect(organize({ ['notes/rules/group.md' as 'knowledge.md']: 'overwrite' })).rejects.toThrow()
    expect(readFileSync(rulePath)).toEqual(bytes)
    const changed = await Promise.allSettled([center.note(scope, 4, 'style.md', '/private/tmp/work/alpha'),
      second.note(scope, 4, 'style.md', '/Users/fixture/private')])
    expect(changed.filter(item => item.status === 'fulfilled')).toHaveLength(1)
    const preview = await center.previewInjection('conv:room')
    expect(preview.xml).toMatch(/<active-rules>[\s\S]*<group-prompt>[\s\S]*<memory-index>[\s\S]*<scoped-notes>[\s\S]*<available-skills>/)
    expect(preview.xml).not.toMatch(/\/Users\/|\/private\/|\/tmp\//)
    expect(preview.xml).toContain('核对日志')
    const snapshots = await center.listSnapshots(scope)
    expect(readdirSync(join(root, 'memory-workspace/.snapshots'))).toHaveLength(5)
    const target = snapshots.find(s => s.revision === 2)!
    await expect(center.rollback('conv:room', target.id, 0)).rejects.toThrow('missing_snapshot')
    await expect(center.rollback(scope, target.id, 4)).rejects.toThrow('stale_revision')
    expect((await center.rollback(scope, target.id, 5)).revision).toBe(6)
    expect(second.state(scope).rules).toEqual([before])
    const foreign = Buffer.from('unmanaged\r\n\0')
    writeFileSync(rulePath, foreign)
    await expect(center.rule(scope, 6, { enabled: false }, before.id)).rejects.toBeInstanceOf(ProjectionBlocked)
    expect(readFileSync(rulePath)).toEqual(foreign)
    expect(second.state(scope).revision).toBe(6)
  } finally { center.close(); second.close(); rmSync(root, { recursive: true, force: true }) }
})

it('redacts complete macOS paths containing spaces in both the preview layers and model XML', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-preview-'))
  const center = new MemoryCenter(root, async () => ({}), 'example')
  try {
    const path = '/Users/fixture/Library/Application Support/orca/Private Folder/sensitive-name.md'
    await center.note('shared', 0, 'style.md', '文件位于 ' + path + '。\nhttps://docs.example.test/home/help')
    await center.rule('example:default', 0, { text: '查看 "' + path + '" 后回答' })
    const view = await center.previewInjection('conv:example')
    expect(view.notes).toBe('文件位于 [path]。\nhttps://docs.example.test/home/help')
    expect(view.activeRules).toBe('查看 "[path]" 后回答')
    expect(view.xml).not.toMatch(/fixture|Support|orca|Folder|sensitive-name/)
  } finally { center.close(); rmSync(root, { recursive: true, force: true }) }
})
