// @vitest-environment jsdom
// Event and API state only. Browser geometry is checked separately in Chromium.
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { afterEach, expect, it } from 'vitest'
import { zh } from '../../src/client/locales.ts'
import { dm, fixture, group } from '../fixtures/dingtalk.ts'
import { all, click, field, find, mount, settle, tab, text, type, usePanel } from '../fixtures/panel.tsx'
import { server } from '../fixtures/panel-server.ts'

usePanel()
let close: (() => Promise<void>) | undefined
afterEach(async () => { await close?.(); close = undefined })
async function open(two = false) {
  const f = await fixture()
  close = f.close
  server.dingtalk = f.service
  if (two) { f.ingest('group', { target: group }); f.advance(1) }
  f.ingest('direct')
  await f.service.idle()
  await mount()
  await click(all('.ding-conversation')[0]!)
  return f
}
const settings = () => click(find('工作台设置', '.ding-chat-head button'))
const dialog = (name: string) => find(name, '[role=dialog] .dt-modal-footer button') as HTMLButtonElement
const review = (name: string) => find(name, '.ding-draft-actions button') as HTMLButtonElement

it('migrates a stored DingTalk route and preserves both unsent inputs across IM switches and directory jumps', async () => {
  const key = 'dsh-superagent/route'
  sessionStorage.setItem(key, JSON.stringify({ version: 1, route: { page: 'dingtalk' } }))
  const f = await open(true)
  expect(JSON.parse(sessionStorage.getItem(key)!).route).toEqual({ page: 'im', query: { channel: 'dingtalk' } })
  await click(review('编辑'))
  await type(field<HTMLTextAreaElement>(zh['ding.editText']), 'edit')
  await type(field<HTMLTextAreaElement>(zh['ding.compose']), 'manual')
  await click('飞书')
  expect(all('.ding-workspace')[0]!.hidden).toBe(true)
  expect(all('.im-planned')[0]?.textContent).toContain('Feishu Bot')
  await click('钉钉')
  expect(field<HTMLTextAreaElement>(zh['ding.editText']).value).toBe('edit')
  await click(find('回复目录', '.ding-chat-head button'))
  const entries = () => all('[data-testid=ding-reply-directory] .dt-dir-item')
  await click('当前会话')
  expect(entries()).toHaveLength(1)
  await click('全部会话')
  await click(entries().find(e => e.textContent?.includes(group.title))!)
  expect(all('[data-message-id=group][data-highlight=true]')).toHaveLength(1)
  await click(entries().find(e => e.textContent?.includes(dm.title))!)
  expect(field<HTMLTextAreaElement>(zh['ding.compose']).value).toBe('manual')
  await click(review('暂存 v2'))
  expect(text()).toContain('面板暂存 v2')
  expect(f.draft().revision).toBe(1)
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('clamps four independent drag states on the correct axes and resets each on double click', async () => {
  await open()
  await click(find('回复目录', '.ding-chat-head button'))
  for (const [name, min, initial, max, sign] of [
    ['groups',110,148,240,1], ['list',210,272,420,1], ['right',280,340,480,-1], ['composer',116,156,300,-1],
  ] as const) {
    const handle = all('[data-resizer=' + name + ']')[0]!
    const value = () => Number(handle.getAttribute('aria-valuenow'))
    const drag = (delta: number) => act(() => {
      handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      document.dispatchEvent(new MouseEvent('mousemove', { [name === 'composer' ? 'clientY' : 'clientX']: delta }))
      document.dispatchEvent(new MouseEvent('mouseup'))
    })
    await drag(800 * sign)
    expect(value()).toBe(max)
    await drag(-800 * sign)
    expect(value()).toBe(min)
    await act(() => { handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(value()).toBe(initial)
  }
})

it('requires an explicit release confirmation, revokes on stop and locks manual and reviewed sends in drill', async () => {
  const f = await open()
  await click('一键放行')
  expect(dialog('确认开启').disabled).toBe(true)
  expect(f.service.releases.list()).toEqual([])
  await click(all('[role=dialog] input[type=checkbox]')[0]!)
  await click(dialog('确认开启'))
  expect(f.service.releases.list()).toMatchObject([{ id: dm.id }])
  await click('急停')
  expect(f.service.releases.list()).toEqual([])
  await type(field<HTMLTextAreaElement>(zh['ding.compose']), 'unsent')
  await settings()
  await click('安全演练（禁外发）')
  expect(f.service.releases.mode()).toBe('drill')
  await click(find('关闭', '.dt-mac-header button'))
  expect(review('确认发送').disabled).toBe(true)
  expect(all('.ding-composer button[type=submit]:disabled')).toHaveLength(1)
  await settings()
  await click('正常协作')
  await click(find('关闭', '.dt-mac-header button'))
  expect(review('确认发送').disabled).toBe(false)
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('shows the real 409 rejection and routes an inline correction to a rule before redrafting', async () => {
  const f = await open()
  await f.service.memories.rule('conv:' + dm.id, 0, { text: '不得超过 3 字' })
  await click(review('确认发送'))
  expect(f.draft().state).toBe('blocked_for_review')
  expect(text()).toContain('409 外发审稿拦截 · 待复核')
  expect(all('.dt-gate-box [title=rule_violation]')[0]?.textContent).toBe('不符合当前工作规矩')
  await click(review('矫正'))
  await type(field<HTMLTextAreaElement>(zh['ding.feedback']), '以后必须先确认')
  await click(review(zh['ding.submitCorrection']))
  await f.service.idle()
  await settle()
  expect(text()).toContain('已写入工作规矩')
  expect(f.service.memories.state('dingtalk:default').rules).toMatchObject([{ text: '以后必须先确认' }])
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('uses the picker boundary and registry, previews metadata only and removes just the reference', async () => {
  const f = await open()
  const file = join(f.dir, 'SKILL.md')
  writeFileSync(file, '---\nname: lookup\ndescription: check facts\n---\nprivate instructions')
  server.pickLocalSkill = async () => file
  await settings()
  expect(all('[data-testid=ding-settings-drawer] .im-settings-tabs button').map(e => e.textContent))
    .toEqual(['常规与协作','安全与门禁','本地技能','灵魂与记忆'])
  await click('本地技能')
  await click('从 Finder 选择本地 SKILL.md…')
  await click(dialog('添加引用'))
  expect(f.service.memories.skills.list()).toMatchObject([{ name: 'lookup', enabled: true }])
  await click('预览拟稿 Worker 技能注入')
  const xml = all('[role=dialog] pre')[0]!.textContent!
  expect(xml).toContain('<available-skills>')
  expect(xml).toContain('check facts')
  expect(xml).not.toContain('private instructions')
  expect(xml).not.toContain(f.dir)
  await click(dialog('关闭'))
  await click('lookup')
  expect(f.service.memories.skills.list()[0]?.enabled).toBe(false)
  await click('移除引用')
  expect(f.service.memories.skills.list()).toEqual([])
  expect(existsSync(file)).toBe(true)
  await click('安全与门禁')
  expect(text()).toContain('一键放行白名单')
  await click('灵魂与记忆')
  expect(text()).toContain('前往记忆中心')
  await click('前往记忆中心 →')
  expect(all('[data-testid=memory-center-rules]')).toHaveLength(1)
})

it('previews scoped rules, toggles a check, rolls back and saves a note with the returned revision', async () => {
  const f = await open()
  const center = f.service.memories
  const scope = 'dingtalk:default'
  await center.rule(scope, 0, { text: '必须先确认' })
  await click(tab('记忆'))
  await click('预览注入')
  const xml = all('[role=dialog] pre')[0]!.textContent!
  expect(xml).toMatch(/<active-rules>.*<group-prompt>.*<memory-index>.*<scoped-notes>.*<available-skills>/s)
  expect(xml).not.toContain(f.dir)
  await click(dialog('关闭'))
  await click(all('[data-testid=memory-center-rules] [role=switch]')[0]!)
  expect(center.state(scope).rules[0]?.enabled).toBe(false)
  await click('版本与回滚')
  await click('一键回滚')
  expect(center.state(scope)).toMatchObject({ revision: 3, rules: [{ enabled: true }] })
  await click('背景记忆')
  await click('style.md')
  await type(field<HTMLTextAreaElement>('style.md'), '短句')
  await click('保存并生成快照')
  expect(center.state(scope)).toMatchObject({ revision: 4, notes: { 'style.md': '短句' } })
})
