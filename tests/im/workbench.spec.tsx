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

it('shows a real SOUL rejection and redrafts from one correction field without changing the soul', async () => {
  const f = await open()
  await f.service.memories.saveSoul('# 灵魂\n\n## 绝不越界\n- 不得超过 3 字\n', 0)
  await click(review('确认发送'))
  expect(f.draft().state).toBe('blocked_for_review')
  expect(text()).toContain('未通过审核 · 待复核')
  expect(all('.dt-gate-box [title=soul_never_violation]')[0]?.textContent).toBe('触及灵魂红线')
  await click(review('矫正'))
  const soulBefore = f.service.memories.readSoul().sha256
  expect(all('.ding-entry textarea')).toHaveLength(1)
  expect(all('.ding-entry input, .ding-entry select, .ding-entry [role=radio], .ding-entry [role=checkbox]')).toHaveLength(0)
  expect(all('.ding-entry button').map(button => button.textContent)).toEqual([zh['ding.redraftCorrection'], zh.cancel])
  expect(review(zh['ding.redraftCorrection']).disabled).toBe(true)
  await type(field<HTMLTextAreaElement>(zh['ding.feedback']), '给陈明发排期先给结论')
  await click(review(zh['ding.redraftCorrection']))
  await f.service.idle()
  await settle()
  expect(text()).toContain('已记入长期记忆')
  expect(f.service.memories.listEntries()).toMatchObject([{ text: '给陈明发排期先给结论' }])

  expect(f.draft()).toMatchObject({ revision: 2, memory: { sources: expect.arrayContaining(['MEMORY.md']) } })
  expect(f.service.memories.readSoul().sha256).toBe(soulBefore)
  expect(server.requests.find(r => r.path.endsWith('/correct'))?.body).not.toHaveProperty('action')
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('uses the picker boundary and registry, previews metadata only and removes just the reference', async () => {
  const f = await open()
  const file = join(f.dir, 'SKILL.md')
  writeFileSync(file, '---\nname: lookup\ndescription: check facts\n---\nprivate instructions')
  server.pickLocalSkill = async () => file
  await settings()
  expect(all('[data-testid=ding-settings-drawer] .im-settings-tabs button').map(e => e.textContent))
    .toEqual(['常规与协作', '安全与门禁', '本地技能', '灵魂与记忆'])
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
  expect(text()).toContain('一键放行与黑白名单')
  await click('灵魂与记忆')
  expect(text()).toContain('SOUL.md')
  await click('前往记忆 → 灵魂')
  expect(all('[data-testid=memory-center]')).toHaveLength(1)
  expect(text()).toContain('SOUL.md · 全钉钉账号生效')
})

it('renders the Mac-native account memory center (灵魂 / 长期记忆 / people.md / 历史归档) with zero engineering jargon', async () => {
  const f = await open()
  const center = f.service.memories
  await center.saveSoul('# 灵魂\n\n## 我是谁\n林清远的协作分身\n\n## 工作方式\n- 结论先行\n\n## 绝不越界\n- 禁止口头承诺折扣\n', 0)
  await center.writeTopic('people.md', '## 陈明\n- 看重演示节点\n', 1)
  await center.remember({ text: '给陈明同步进展时标明是否影响周五节点', topic: 'people.md' }, 2)
  await click(tab('记忆'))
  const bodyText = text()
  expect(bodyText).toContain('灵魂')
  expect(bodyText).toContain('长期记忆')
  expect(bodyText).toContain('people.md')
  expect(bodyText).not.toMatch(/Steward|作用域|XML|Token 估算|人设与原则|写者守卫/)

  expect(all('.mem-app textarea, .mem-app [contenteditable], .mem-app input:not([type=search])')).toHaveLength(0)
  await type(all('.mem-app input[type=search]')[0] as HTMLInputElement, '其他')
  expect(all('.mem-row')).toHaveLength(0)
  await type(all('.mem-app input[type=search]')[0] as HTMLInputElement, '')
  await click(find('忘却', '.mem-app button'))
  expect(center.listEntries()).toEqual([])
  await click(find('立即整理', '.mem-app button'))
  expect(center.readAccount().lastMaintenance).toBeGreaterThan(0)
  expect(text()).toContain('上次整理')
  await click(all('[data-testid=nav-soul]')[0]!)
  expect(text()).toContain('SOUL.md · 全钉钉账号生效')
  expect(text()).toContain('禁止口头承诺折扣')

  await click(all('[data-testid="nav-note-people.md"]')[0]!)
  expect(text()).toContain('memory/people.md')
  expect(text()).toContain('看重演示节点')
  expect(all('.mem-app textarea')).toHaveLength(0)
  await click(all('[data-testid="nav-note-archive.md"]')[0]!)
  expect(text()).toContain('给陈明同步进展时标明是否影响周五节点')
  expect(text()).toContain('· moved')
})

it('allows a short optional explanation when closing an unedited draft', async () => {
  const f = await open()
  await click(review(zh.close))
  await type(all('[role=dialog] input[placeholder="为什么不需要回复？"]')[0] as HTMLInputElement, '日报机器人无需回复')
  await click(find(zh.confirm, '[role=dialog] button'))
  await f.service.idle()
  expect(f.service.memories.listEntries('日报机器人')).toHaveLength(1)
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('synchronizes the header, the global switch and both named lists in the same workbench', async () => {
  const f = await open(true)
  const header = () => find('一键放行', '.ding-chat-head button')
  const show = async () => { await settings(); await click('安全与门禁') }
  const hide = () => click(find('关闭', '.dt-mac-header button'))
  const confirm = async () => { await click(all('.dt-modal input')[0]!); await click(dialog('确认开启')) }
  const row = (list: string) => all('[aria-label="' + list + '"] .dt-mac-list-name').map(item => item.textContent)
  expect(header().textContent).toContain('跟随全局')
  await click(header())
  await confirm()
  await show()
  expect(row('白名单')).toEqual([dm.title])
  await click('移至黑名单')
  expect(row('白名单')).toEqual([])
  expect(row('黑名单')).toEqual([dm.title])
  expect(header().getAttribute('aria-pressed')).toBe('false')
  await click('全局一键放行')
  await confirm()
  expect(header().textContent).toContain('已禁止')
  await click('移出并放行')
  expect(header().getAttribute('aria-pressed')).toBe('true')
  expect(header().textContent).toContain('跟随全局')
  await hide()
  await click(header())
  await show()
  expect(row('黑名单')).toEqual([dm.title])
  await type(field<HTMLInputElement>('搜索会话'), group.title.slice(0, 4))
  await click('加入白名单')
  expect(row('白名单')).toEqual([group.title])
  await click('移至白名单')
  expect(header().textContent).toContain('已开启')
  await click('全局一键放行')
  await hide()
  await click(header())
  expect(header().textContent).toContain('跟随全局')
  await show()
  expect(row('白名单')).toEqual([group.title])
  expect(row('黑名单')).toEqual([])
  expect(all('.dt-mac-body')[0]!.textContent).not.toMatch(/Steward|409|本机同源|direct-1|group-1/)
  expect(f.dws.send).not.toHaveBeenCalled()
})
