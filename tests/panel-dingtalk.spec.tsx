// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { account, dm, fixture, reply } from './fixtures/dingtalk.ts'
import { all, click, field, find, mount, remount, settle, tab, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
let close: (() => Promise<void>) | undefined
afterEach(async () => { await close?.(); close = undefined })
async function chat() {
  const f = await fixture(async (kind, input) => kind === 'draft'
    ? { text: JSON.stringify(input).includes('Concise and direct') ? 'Short revised text' : 'Initial review text' }
    : { entries: kind === 'correction' ? [{ file: 'memory', key: 'tone', text: 'Concise and direct' }] : [] })
  close = f.close
  server.dingtalk = f.service
  f.ingest('ui')
  await f.service.idle()
  await mount()
  await click(all('.ding-conversation')[0]!)
  return f
}
const action = (label: string) => find(label, '.ding-draft button') as HTMLButtonElement
const update = async () => {
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await settle()
}
const modalButton = (label: string) => find(label, '[role="dialog"] button')

it.each(['fresh', 'legacy Overview'])('opens DingTalk on %s, keeps Overview second, and restores an explicit Overview selection', async initial => {
  const routeKey = 'dsh-superagent/route'
  if (initial === 'legacy Overview') sessionStorage.setItem(routeKey, JSON.stringify({ route: { page: 'overview' }, stack: [] }))
  await mount(en)
  expect(JSON.parse(sessionStorage.getItem(routeKey)!)).toMatchObject({ version: 1, route: { page: 'dingtalk' } })
  expect(server.requests.some(request => request.path === 'overview')).toBe(false)
  expect(tab('DingTalk').getAttribute('aria-selected')).toBe('true')
  expect(all('[role="tab"]').slice(0, 2).map(element => element.textContent)).toEqual(['DingTalk', 'Overview'])
  expect(all('.dt-page--chat-workspace')).toHaveLength(1)
  await click(tab('Overview'))
  expect(all('.dt-page--chat-workspace')).toHaveLength(0)
  expect(JSON.parse(sessionStorage.getItem(routeKey)!)).toMatchObject({ version: 1, route: { page: 'overview' } })
  const overviewReads = server.requests.filter(request => request.path === 'overview').length
  expect(overviewReads).toBeGreaterThan(0)
  await remount(en)
  expect(tab('Overview').getAttribute('aria-selected')).toBe('true')
  expect(server.requests.filter(request => request.path === 'overview').length).toBeGreaterThan(overviewReads)
})

it('uses four independent buttons, sends a plain edited draft and preserves input through a refresh', async () => {
  const f = await chat()
  expect(all('.ding-draft-actions button').map(button => button.textContent)).toEqual(['发送', '编辑', '矫正', '关闭'])
  expect(tab('钉钉消息 (1)')).toBeDefined()
  await click(action(zh['ding.edit']))
  const editor = field<HTMLTextAreaElement>(zh['ding.editText'])
  await type(editor, 'New **plain** text')
  await update()
  expect(editor.value).toBe('New **plain** text')
  await click(action(zh.close))
  expect(text()).toContain(zh['ding.confirmClose'])
  await click(modalButton(zh.cancel))
  expect(editor.value).toBe('New **plain** text')
  await click(action(zh['ding.revert']))
  expect(editor.value).toBe('Initial review text')
  await type(editor, 'New **plain** text')
  await click(action(zh['ding.sendEdited']))
  expect(f.dws.send.mock.calls[0]?.[2]).toBe('New **plain** text')
  await f.service.idle()
  expect(text()).toContain(zh['ding.editedSent'])
  expect(all('.ding-message[data-own="true"]')).toHaveLength(1)
  expect(f.service.memoryView(dm.id, account.profile).jobs).toContainEqual(expect.objectContaining({ kind: 'edited' }))
})

it('disables sends while offline, prompts for new context, and retries only a definite failure', async () => {
  const f = await chat()
  f.dws.loggedIn = false
  f.service.refresh()
  await vi.waitFor(() => expect(f.service.status().loggedIn).toBe(false))
  await update()
  expect(action(zh['ding.send']).disabled).toBe(true)
  expect(action(zh['ding.correct']).disabled).toBe(false)
  await click(action(zh['ding.edit']))
  expect(action(zh['ding.sendEdited']).disabled).toBe(true)
  await click(action(zh.cancel))
  expect((field<HTMLTextAreaElement>(zh['ding.compose']).closest('form')!.querySelector('[type=submit]') as HTMLButtonElement).disabled).toBe(true)
  f.dws.loggedIn = true
  await vi.waitFor(() => expect(f.service.status().connectionState).toBe('connected'))
  f.advance(800)
  f.ingest('newer')
  await f.service.idle()
  await update()
  const old = all('.ding-draft[data-state="stale_pending"]')[0]!
  await click(old.querySelector<HTMLButtonElement>('button.dt-btn-primary')!)
  expect(text()).toContain(zh['ding.confirmStale'])
  expect(f.dws.send).not.toHaveBeenCalled()
  await click(modalButton(zh.cancel))
  expect(f.dws.send).not.toHaveBeenCalled()
  await click(old.querySelector<HTMLButtonElement>('button.dt-btn-primary')!)
  f.dws.send.mockResolvedValueOnce(reply('failed'))
  await click(modalButton(zh.confirm))
  expect(text()).toContain(zh['ding.sendFailed'])
  await click(action(zh['ding.retrySend']))
  await click(modalButton(zh.confirm))
  expect(f.dws.send).toHaveBeenCalledTimes(2)
  expect(all('.ding-message[data-own="true"]')).toHaveLength(1)
})

it('shows a 409 without discarding the editor and blocks a blind submit against a newer revision', async () => {
  const f = await chat()
  await click(action(zh['ding.edit']))
  const editor = field<HTMLTextAreaElement>(zh['ding.editText'])
  await type(editor, 'unsaved input')
  const draft = f.draft()
  f.service.regenerate(draft.id, account.profile, draft.revision)
  await f.service.idle()
  await click(action(zh['ding.sendEdited']))
  expect(text()).toContain(zh['ding.error.conflict'])
  expect(field<HTMLTextAreaElement>(zh['ding.editText']).value).toBe('unsaved input')
  expect(action(zh['ding.sendEdited']).disabled).toBe(true)
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('retains unsaved correction on polling, confirms closing, supports undo, and redrafts only after saving memory', async () => {
  const f = await chat()
  await click(action(zh['ding.correct']))
  const editor = field<HTMLTextAreaElement>(zh['ding.feedback'])
  await type(editor, 'Concise and direct please')
  await update()
  expect(field<HTMLTextAreaElement>(zh['ding.feedback']).value).toBe('Concise and direct please')
  await click(action(zh.close))
  expect(text()).toContain(zh['ding.confirmClose'])
  await click(modalButton(zh.cancel))
  expect(field<HTMLTextAreaElement>(zh['ding.feedback']).value).toBe('Concise and direct please')
  await click(action(zh.close))
  await click(modalButton(zh.confirm))
  expect(all('.ding-draft')).toHaveLength(0)
  expect(text()).toContain(zh['ding.dismissed'])
  await click(zh['ding.undo'])
  expect(all('.ding-draft')).toHaveLength(1)
  expect(f.service.memoryView(dm.id, account.profile).jobs.some(job => job.kind === 'correction')).toBe(false)
  await click(action(zh['ding.correct']))
  await type(field<HTMLTextAreaElement>(zh['ding.feedback']), 'Concise and direct please')
  await click(action(zh['ding.submitCorrection']))
  await f.service.idle()
  await update()
  expect(text()).toContain('Short revised text')
  expect(f.dws.send).not.toHaveBeenCalled()
  await click(find(zh['ding.memory'], '.ding-chat-head button'))
  await click(zh['ding.file.memory'])
  expect(text()).toContain('Concise and direct')
  expect(text()).toContain(zh['ding.jobState.committed'])
})

it('sends manual text explicitly and renders unknown delivery without any retry button', async () => {
  const f = await chat()
  f.dws.send.mockResolvedValueOnce(reply('unknown'))
  await type(field<HTMLTextAreaElement>(zh['ding.compose']), 'Literal *manual* text')
  await click(zh['ding.manualSend'])
  expect(f.dws.send.mock.calls[0]?.[2]).toBe('Literal *manual* text')
  expect(text()).toContain(zh['ding.sendUnknown'])
  expect((find(zh['ding.manualSend'], '.ding-composer button') as HTMLButtonElement).disabled).toBe(true)
  expect(all('.ding-composer button').some(button => button.textContent === zh['ding.retrySend'])).toBe(false)
})

it('disables draft actions while one explicit send is still in flight', async () => {
  const f = await chat()
  const delivery = Promise.withResolvers<ReturnType<typeof reply>>()
  f.dws.send.mockImplementationOnce(async () => delivery.promise)
  const send = action(zh['ding.send'])
  try {
    await act(async () => { send.click(); send.click() })
    expect(f.dws.send).toHaveBeenCalledTimes(1)
    expect(action(zh['ding.state.sending']).disabled).toBe(true)
    expect(action(zh['ding.edit']).disabled).toBe(true)
  } finally {
    await act(async () => { delivery.resolve(reply('delivered')) })
  }
  await settle()
  expect(all('.ding-message[data-own="true"]')).toHaveLength(1)
})
