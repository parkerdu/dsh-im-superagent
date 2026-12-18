// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { clearDingtalkReturnState } from '../../src/client/im/return-anchor.ts'
import { dm, fixture, group } from '../fixtures/dingtalk.ts'
import { all, click, mount, remount, text, usePanel } from '../fixtures/panel.tsx'
import { server } from '../fixtures/panel-server.ts'

usePanel()
let close: (() => Promise<void>) | undefined
afterEach(async () => {
  clearDingtalkReturnState()
  await close?.()
  close = undefined
})

it('renders the minimal 「正在拟稿中」 card with pulse dot and 「查看运行轨迹」 without noisy step narration', async () => {
  let resolveGenerate!: (value: unknown) => void
  const f = await fixture(async task => task === 'draft'
    ? await new Promise(resolve => { resolveGenerate = resolve })
    : { entries: [] })
  close = f.close
  server.dingtalk = f.service
  f.ingest('live-gen')
  await vi.waitFor(() => expect(f.draft().state).toBe('generating'))

  // Simulate DraftQueue having bound workerSessionId before the model settles.
  const current = f.draft()
  f.store.db.prepare('UPDATE dt_draft SET value=? WHERE id=?').run(
    JSON.stringify({ ...current, workerSessionId: 'im-draft-live001' }),
    current.id,
  )

  await mount()
  await click(all('.ding-conversation')[0]!)

  const card = all('.ding-draft[data-state=generating]')[0]!
  expect(card).toBeDefined()
  expect(card.querySelector('.dt-pulse-dot')).not.toBeNull()
  expect(card.textContent).toContain('正在拟稿中')
  // Owner hard requirement #2: zero noisy or simulated step narration copy.
  for (const forbidden of ['已读取记忆与原则', '已加载发布规范技能', '正在结合沟通原则', '思考步骤']) {
    expect(card.textContent).not.toContain(forbidden)
  }

  const traceBtn = card.querySelector('[data-testid=draft-view-trace]') as HTMLButtonElement
  expect(traceBtn).not.toBeNull()
  expect(traceBtn.textContent).toContain('查看运行轨迹')
  expect(card.textContent).toContain('取消')

  await click(traceBtn)
  expect(server.opened).toEqual(['im-draft-live001'])

  resolveGenerate({ text: '已收到，准时参加。' })
  await f.service.idle()
})

it('hides trace/session buttons on legacy drafts without workerSessionId and shows them on bound completed/failed drafts', async () => {
  const f = await fixture()
  close = f.close
  server.dingtalk = f.service
  f.ingest('legacy-msg')
  await f.service.idle()

  await mount()
  await click(all('.ding-conversation')[0]!)

  // Legacy draft has no workerSessionId -> zero dead/disabled trace or session buttons.
  expect(all('[data-testid=draft-view-trace]')).toHaveLength(0)
  expect(all('[data-testid=draft-view-session]')).toHaveLength(0)
  expect(all('.ding-draft-actions button').map(b => b.textContent)).toEqual(['确认发送', '编辑', '矫正', '关闭'])

  // Bind workerSessionId on a completed draft -> quiet 「查看会话」 button opens the DSH Session.
  const bound = f.draft()
  f.store.db.prepare('UPDATE dt_draft SET value=? WHERE id=?').run(
    JSON.stringify({ ...bound, workerSessionId: 'im-draft-done002' }),
    bound.id,
  )
  await remount()
  await click(all('.ding-conversation')[0]!)
  const sessionBtn = all('[data-testid=draft-view-session]')[0] as HTMLButtonElement
  expect(sessionBtn).toBeDefined()
  expect(sessionBtn.textContent).toContain('查看会话')
  expect(all('.ding-draft-actions button').map(b => b.textContent)).toEqual(['确认发送', '编辑', '矫正', '关闭'])
  await click(sessionBtn)
  expect(server.opened).toContain('im-draft-done002')

  // Generation failed draft with workerSessionId shows sanitized Chinese error + 「查看运行轨迹」.
  f.store.db.prepare('UPDATE dt_draft SET state=?, value=? WHERE id=?').run(
    'generation_failed',
    JSON.stringify({ ...bound, state: 'generation_failed', text: '模型调用超时，请重试', draftError: '模型调用超时，请重试', workerSessionId: 'im-draft-fail003' }),
    bound.id,
  )
  await remount()
  await click(all('.ding-conversation')[0]!)
  expect(text()).toContain('模型调用超时，请重试')
  const failTrace = all('[data-testid=draft-view-trace]')[0] as HTMLButtonElement
  expect(failTrace).toBeDefined()
  await click(failTrace)
  expect(server.opened).toContain('im-draft-fail003')
})

it('restores the exact DingTalk conversation when returning after clicking 「查看会话」', async () => {
  const f = await fixture()
  close = f.close
  server.dingtalk = f.service
  f.ingest('dm-msg', { target: dm })
  f.advance(10)
  f.ingest('group-msg', { target: group })
  await f.service.idle()

  const groupDraft = f.service.messages(group.id, f.service.status().account!.profile).drafts[0]!
  f.store.db.prepare('UPDATE dt_draft SET value=? WHERE id=?').run(
    JSON.stringify({ ...groupDraft, workerSessionId: 'im-draft-group99' }),
    groupDraft.id,
  )

  await mount()
  const convButtons = all('.ding-conversation')
  const groupButton = convButtons.find(btn => btn.textContent?.includes(group.title))!
  await click(groupButton)
  await click(all('[data-testid=draft-view-session]')[0]!)
  expect(server.opened).toContain('im-draft-group99')

  // Simulate unmounting and remounting the Superagent panel when returning from the DSH Session.
  await remount()
  const activeHead = all('.ding-chat-head')[0]
  expect(activeHead?.textContent).toContain(group.title)
})
